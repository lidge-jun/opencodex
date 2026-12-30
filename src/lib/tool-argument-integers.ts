/** JSON Schema subset we need; provider tool schemas are untrusted input. */
type SchemaNode = Record<string, unknown>;

function asSchema(value: unknown): SchemaNode | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as SchemaNode
    : undefined;
}

/** True when the node declares `integer`, including `["integer","null"]` unions. */
function declaresInteger(schema: SchemaNode): boolean {
  const type = schema.type;
  if (type === "integer") return true;
  return Array.isArray(type) && type.includes("integer");
}

/** True when the node declares `string`, including `["string","null"]` unions. */
function declaresString(schema: SchemaNode): boolean {
  const type = schema.type;
  if (type === "string") return true;
  return Array.isArray(type) && type.includes("string");
}

// Generic names (`start`, `end`, `priority`, `port`) would silently rewrite a third-party tool's
// fractional value, so a new entry needs its own evidence, not a plausible-sounding name.
const U64_NUMBER_FIELDS = new Set(["timeout_ms"]);

// Issue #2443 / #2451: Codex Desktop's bare `wait` tool has the same schema/runtime split for
// `yield_time_ms` and `max_tokens`.
const U64_NUMBER_FIELDS_BY_TOOL = new Map<string, ReadonlySet<string>>([
  ["wait", new Set(["yield_time_ms", "max_tokens"])],
]);

/** True when the node accepts a JSON number (`integer` or `number`), so a numeric
 * value is already schema-valid and must not be rewritten into a string. */
function declaresNumeric(schema: SchemaNode): boolean {
  const type = schema.type;
  if (type === "integer" || type === "number") return true;
  return Array.isArray(type) && (type.includes("integer") || type.includes("number"));
}

/**
 * Resolve a local `$ref` (`#/$defs/Foo`, `#/definitions/Foo`).
 *
 * Only same-document refs are followed: a remote ref is not fetchable here, and a
 * schema we cannot resolve must leave its values untouched rather than guessed at.
 */
function resolveRef(schema: SchemaNode, root: SchemaNode, seen: Set<string>): SchemaNode | undefined {
  const ref = schema.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return schema;
  if (seen.has(ref)) return undefined; // cyclic $ref: stop rather than recurse forever
  seen.add(ref);
  let node: unknown = root;
  for (const rawSegment of ref.slice(2).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    const current = asSchema(node);
    if (!current) return undefined;
    node = current[segment];
  }
  const resolved = asSchema(node);
  return resolved ? resolveRef(resolved, root, seen) : undefined;
}

/** Composition keywords whose branches may carry the integer declaration. */
const COMPOSITION_KEYS = ["anyOf", "oneOf", "allOf"] as const;

function compositionBranches(schema: SchemaNode): SchemaNode[] {
  const branches: SchemaNode[] = [];
  for (const key of COMPOSITION_KEYS) {
    const value = schema[key];
    if (!Array.isArray(value)) continue;
    for (const branch of value) {
      const node = asSchema(branch);
      if (node) branches.push(node);
    }
  }
  return branches;
}

/**
 * A JS number can only represent integers exactly up to 2^53-1. Beyond that a
 * rewrite would emit a silently different value, so the original text stays.
 */
function safelyIntegral(value: number): boolean {
  return Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

interface CoerceResult {
  value: unknown;
  changed: boolean;
}

interface NumberToken {
  start: number;
  raw: string;
  replacement?: string;
}

function coerceValue(
  value: unknown,
  schema: SchemaNode | undefined,
  root: SchemaNode,
  depth: number,
  numbers: Map<string, NumberToken>,
  toolName?: string,
  propertyName?: string,
): CoerceResult {
  // A hostile or deeply nested schema must not blow the stack.
  if (depth > 64) return { value, changed: false };
  // Only scanner-created placeholders reach numeric coercion. Real strings, including
  // escaped strings that resemble a placeholder, keep their original type and bytes.
  const token = typeof value === "string" ? numbers.get(value) : undefined;
  if (token) {
    const numeric = Number(token.raw);
    // Number() can round a non-integral token onto an integer (1e-400 -> 0, or
    // 9007199254740990.5 -> 9007199254740990). Such a token never counts as integral:
    // it keeps its bytes so the client sees the value that was actually sent.
    if (Number.isInteger(numeric) && !tokenDenotesInteger(token.raw)) return { value, changed: false };
    const result = coerceValue(numeric, schema, root, depth, numbers, toolName, propertyName);
    if (result.changed) token.replacement = JSON.stringify(result.value);
    return result;
  }
  const resolved = schema ? resolveRef(schema, root, new Set()) : undefined;

  if (typeof value === "number") {
    if (!resolved) return { value, changed: false };
    const branches = compositionBranches(resolved);
    // #2316: a known Codex-native u64 field counts as integer-declared even when the
    // advertised schema says `number`, but only when the field really is numeric —
    // an allowlisted name over a string-typed field is a disagreement, not a repair.
    const nativeU64Field = propertyName !== undefined
      && (
        U64_NUMBER_FIELDS.has(propertyName)
        || U64_NUMBER_FIELDS_BY_TOOL.get(toolName ?? "")?.has(propertyName) === true
      );
    const nativeU64Declared = nativeU64Field
      && (declaresNumeric(resolved) || branches.some(declaresNumeric));
    const integerDeclared = declaresInteger(resolved)
      || branches.some(declaresInteger)
      || nativeU64Declared;
    if (!integerDeclared && safelyIntegral(value)) {
      const stringDeclared = declaresString(resolved) || branches.some(declaresString);
      const numericDeclared = declaresNumeric(resolved) || branches.some(declaresNumeric);
      if (stringDeclared && !numericDeclared) {
        return { value: String(value), changed: true };
      }
    }
    // Not an integer field, already an integer, non-integral, or unrepresentable:
    // in every one of those cases the received value is the right thing to keep.
    if (!integerDeclared || !safelyIntegral(value)) return { value, changed: false };
    // `120000.0` and `120000` are the same JS number; the difference is only in the
    // serialized text, which is repaired by re-stringifying only this number token.
    return { value, changed: true };
  }

  if (Array.isArray(value)) {
    const itemSchema = resolved ? asSchema(resolved.items) : undefined;
    let changed = false;
    const next = value.map(entry => {
      // Array items have no property name of their own; passing the array's key would
      // let `timeout_ms: [1.5]` inherit the allowlist. Items are judged by schema only.
      const result = coerceValue(entry, itemSchema, root, depth + 1, numbers, toolName);
      if (result.changed) changed = true;
      return result.value;
    });
    return changed ? { value: next, changed } : { value, changed: false };
  }

  const object = asSchema(value);
  if (!object) return { value, changed: false };

  const properties = resolved ? asSchema(resolved.properties) : undefined;
  const additional = resolved ? asSchema(resolved.additionalProperties) : undefined;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(object)) {
    const childSchema = asSchema(properties?.[key]) ?? additional;
    const result = coerceValue(entry, childSchema, root, depth + 1, numbers, toolName, key);
    if (result.changed) changed = true;
    next[key] = result.value;
  }
  return changed ? { value: next, changed } : { value, changed: false };
}

const JSON_STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const INTEGRAL_FLOAT_TOKEN = /^-?(?:0|[1-9]\d*)\.0+$/;

/** True when a JSON number token's exact decimal value is an integer, judged from its text. */
function tokenDenotesInteger(raw: string): boolean {
  const match = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match) return false;
  const digits = match[1]! + (match[2] ?? "");
  // A zero significand is exactly zero for any exponent, even one Number() cannot hold.
  if (/^0*$/.test(digits)) return true;
  const exponent = Number(match[3] ?? "0");
  if (!Number.isFinite(exponent)) return false;
  const point = match[1]!.length + exponent;
  const fraction = point <= 0 ? digits : digits.slice(point);
  return /^0*$/.test(fraction);
}

/**
 * Mask numbers before schema traversal and retain their original positions. A prefix absent
 * from every decoded input string (including keys) prevents placeholder collisions.
 * Applying repairs to the original text also preserves tokens hidden by duplicate keys.
 */
function maskNumberTokens(json: string): { masked: string; numbers: Map<string, NumberToken> } {
  const base = "\u0000ocx-number:";
  const usedTags = new Set<string>();
  for (const [raw] of json.matchAll(JSON_STRING_OR_NUMBER)) {
    if (!raw.startsWith('"')) continue;
    const value = JSON.parse(raw) as string;
    if (!value.startsWith(base)) continue;
    const end = value.indexOf(":", base.length);
    if (end >= 0) usedTags.add(value.slice(base.length, end));
  }
  let tag = 0;
  while (usedTags.has(String(tag))) tag += 1;
  const prefix = `${base}${tag}:`;
  const numbers = new Map<string, NumberToken>();
  const masked = json.replace(JSON_STRING_OR_NUMBER, (raw: string, start: number) => {
    if (raw.startsWith('"')) return raw;
    const key = `${prefix}${numbers.size}`;
    numbers.set(key, { start, raw });
    return JSON.stringify(key);
  });
  return { masked, numbers };
}

export function coerceIntegerToolArguments(
  args: string,
  parameters: Record<string, unknown> | undefined,
  toolName?: string,
): string {
  if (!parameters || !args) return args;
  // Cheap reject: a payload with no digit cannot need either repair (integral-float
  // -> integer, or bare-integer -> string).
  if (!/\d/.test(args)) return args;
  let parsed: unknown;
  let numbers: Map<string, NumberToken>;
  try {
    // Validate before masking so token substitution cannot turn malformed JSON valid.
    JSON.parse(args);
    const masked = maskNumberTokens(args);
    numbers = masked.numbers;
    parsed = JSON.parse(masked.masked);
  } catch {
    // Malformed or still-streaming arguments are not this function's problem; the
    // existing paths already handle them.
    return args;
  }
  const root = parameters as SchemaNode;
  const result = coerceValue(parsed, root, root, 0, numbers, toolName);
  if (!result.changed) return args;
  const chunks: string[] = [];
  let cursor = 0;
  for (const token of numbers.values()) {
    const replacement = token.replacement
      ?? (INTEGRAL_FLOAT_TOKEN.test(token.raw) && Number.isSafeInteger(Number(token.raw))
        ? JSON.stringify(Number(token.raw))
        : token.raw);
    chunks.push(args.slice(cursor, token.start), replacement);
    cursor = token.start + token.raw.length;
  }
  chunks.push(args.slice(cursor));
  return chunks.join("");
}
