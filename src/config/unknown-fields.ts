/**
 * Keeps fields of `config.json` that a later build wrote and this one does not know.
 *
 * A closed object (zod `.strict()`, zod's default strip mode, or a hand-written validator with a
 * fixed key list) either drops an unknown key or fails as a whole because of it. So:
 *
 * - on load, a block that holds an unknown key reads as it always has, usually as absent. Unknown keys
 *   are removed from the in-memory copy only where one of them would break more than its own block.
 * - on save, `restoreUnknownConfigFields` compares the file's own JSON with the candidate and puts
 *   back what this build could not see. A key it could see and the candidate lacks was deleted, and
 *   stays deleted.
 *
 * Open objects (the document root, a provider row) carry unknown keys in memory and need no help.
 * Messages name key paths, never values.
 */
import * as z from "zod/v4";
import { redactSecretString } from "../lib/redact";

export type FieldShape =
  | { readonly kind: "leaf" }
  | { readonly kind: "array"; readonly element: FieldShape }
  | {
    readonly kind: "record";
    readonly value: FieldShape;
    /** The load drops a whole row only to retire it, so a missing row never comes back. */
    readonly retiresRows?: boolean;
  }
  | {
    readonly kind: "object";
    readonly fields: ReadonlyMap<string, FieldShape>;
    /** Unknown keys survive the parse, so memory already carries them. */
    readonly open: boolean;
    /** An unknown key costs at most this block when it is read, so the load leaves it in place. */
    readonly contained?: boolean;
  };
export type ObjectShape = Extract<FieldShape, { kind: "object" }>;
type FieldPath = readonly (string | number)[];
type JsonRecord = Record<string, unknown>;

const LEAF: FieldShape = { kind: "leaf" };

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An object with a fixed key list that a hand-written validator enforces. */
export function closedShape(keys: Iterable<string>, nested: Readonly<Record<string, FieldShape>> = {}): ObjectShape {
  return { kind: "object", open: false, fields: new Map([...keys].map(key => [key, nested[key] ?? LEAF])) };
}

function mergeObjectShapes(shapes: readonly ObjectShape[]): ObjectShape {
  const fields = new Map<string, FieldShape>();
  for (const shape of shapes) for (const [key, field] of shape.fields) {
    if (!fields.has(key) || fields.get(key)!.kind === "leaf") fields.set(key, field);
  }
  return { kind: "object", open: shapes.some(shape => shape.open), contained: shapes.some(shape => shape.contained), fields };
}

/** The same shape with every closed object in it marked as contained, or as not contained. */
export function withContained(shape: FieldShape, contained: boolean): FieldShape {
  if (shape.kind === "leaf") return shape;
  if (shape.kind === "array") return { ...shape, element: withContained(shape.element, contained) };
  if (shape.kind === "record") return { ...shape, value: withContained(shape.value, contained) };
  return { ...shape, contained, fields: new Map([...shape.fields].map(([key, field]) => [key, withContained(field, contained)])) };
}

/** Read the key structure out of a zod schema. Anything without one is a leaf. */
export function shapeOfSchema(schema: z.ZodType): FieldShape {
  const def = (schema as unknown as { _zod: { def: Record<string, unknown> & { type: string } } })._zod.def;
  if (def.type === "object") {
    const catchall = def.catchall as z.ZodType | undefined;
    const open = catchall !== undefined && (catchall as unknown as { _zod: { def: { type: string } } })._zod.def.type !== "never";
    // Without a catchall the parse drops the unknown keys by itself.
    return { kind: "object", open, contained: catchall === undefined, fields: new Map(Object.entries(def.shape as Record<string, z.ZodType>)
      .map(([key, field]) => [key, shapeOfSchema(field)])) };
  }
  if (def.type === "array") return { kind: "array", element: shapeOfSchema(def.element as z.ZodType) };
  if (def.type === "record") return { kind: "record", value: shapeOfSchema(def.valueType as z.ZodType) };
  if (def.type === "union") {
    const objects = (def.options as z.ZodType[]).map(shapeOfSchema).filter((shape): shape is ObjectShape => shape.kind === "object");
    return objects.length > 0 ? mergeObjectShapes(objects) : LEAF;
  }
  if (def.type === "pipe") {
    const input = shapeOfSchema(def.in as z.ZodType);
    return input.kind === "leaf" ? shapeOfSchema(def.out as z.ZodType) : input;
  }
  // optional, nullable, default, readonly and the other single-schema wrappers.
  const inner = def.innerType ? shapeOfSchema(def.innerType as z.ZodType) : LEAF;
  return def.type === "catch" ? withContained(inner, true) : inner;
}

/** Vendor keys without a rule in the shared redactor, and long mixed-case names with digits. */
const KEY_LIKE_NAME = /^(?=.{20})(?:AIza|xai-|gsk_)|^(?=.{24})(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[\w-]+$/;

/** A key name comes from the file and can be a pasted secret or hold control characters. */
export function formatFieldPath(path: FieldPath): string {
  return path.map(segment => {
    const text = redactSecretString(String(segment));
    const safe = KEY_LIKE_NAME.test(text) ? "[REDACTED]" : text;
    return /^[\w@/:+\[\]-]+$/.test(safe) ? safe : JSON.stringify(safe);
  }).join(".");
}

function childShape(shape: FieldShape, key: string): FieldShape | undefined {
  if (shape.kind === "record") return shape.value;
  return shape.kind === "object" ? shape.fields.get(key) : undefined;
}

export function hasUnknownFields(shape: FieldShape, value: unknown): boolean {
  if (shape.kind === "leaf") return false;
  if (shape.kind === "array") return Array.isArray(value) && value.some(item => hasUnknownFields(shape.element, item));
  if (!isRecord(value)) return false;
  return Object.keys(value).some(key => {
    const child = childShape(shape, key);
    return child ? hasUnknownFields(child, value[key]) : shape.kind === "object" && !shape.open;
  });
}

/** The path of every unknown key of a closed object. */
export function unknownFieldPaths(shape: FieldShape, value: unknown, path: FieldPath = []): string[] {
  if (!hasUnknownFields(shape, value)) return [];
  if (shape.kind === "array") return (value as unknown[]).flatMap((item, index) => unknownFieldPaths(shape.element, item, [...path, index]));
  return Object.entries(value as JsonRecord).flatMap(([key, item]) => {
    const child = childShape(shape, key);
    if (child) return unknownFieldPaths(child, item, [...path, key]);
    return shape.kind === "object" && !shape.open ? [formatFieldPath([...path, key])] : [];
  });
}

/** Remove the unknown keys that are not contained from a parsed document, in place. */
export function stripUnknownFields(shape: FieldShape, value: unknown): void {
  if (shape.kind === "array") {
    if (Array.isArray(value)) for (const item of value) stripUnknownFields(shape.element, item);
    return;
  }
  if (shape.kind === "leaf" || !isRecord(value)) return;
  for (const key of Object.keys(value)) {
    const child = childShape(shape, key);
    if (child) stripUnknownFields(child, value[key]);
    else if (shape.kind === "object" && !shape.open && !shape.contained) delete value[key];
  }
}

/** The edit would lose unknown fields, because nothing says which new entry they belong to. */
export class ConfigUnknownFieldConflictError extends Error {
  readonly code = "CONFIG_UNKNOWN_FIELD_CONFLICT";
  constructor(readonly fieldPath: string) {
    super(`config write refused: an entry of ${fieldPath} holds fields this OpenCodex does not know and has no unique id, so the edited list cannot keep them. Nothing was saved.`);
    this.name = "ConfigUnknownFieldConflictError";
  }
}

/** Assigning `__proto__` would call its setter, so every restored key is defined instead. */
function setOwn(target: JsonRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function ownValue(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function entryId(value: unknown): string | undefined {
  const id = ownValue(value, "id");
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function entryWithId(value: unknown, id: string): unknown {
  return Array.isArray(value) ? value.find(item => entryId(item) === id) : undefined;
}

export interface RestoreUnknownFieldsOptions {
  /** This build's own reading of `raw`, or null when it has none. Called only when needed. */
  loaded: () => unknown;
  /** Top-level keys the writer deleted explicitly. */
  deleted?: ReadonlySet<string>;
  /** Top-level keys the writer ever held. A key outside it was added to the file behind its back. */
  held?: ReadonlySet<string>;
}

/**
 * Return `next` with the fields of `raw` this build does not know. Neither input is modified.
 *
 * A block that `next` lacks comes back only when the load dropped it as well: the writer never saw
 * it, so its absence is not a deletion. Entries of a list are matched by `id`.
 */
export function restoreUnknownFields(
  shape: FieldShape, raw: unknown, next: unknown, { loaded, deleted, held }: RestoreUnknownFieldsOptions,
): unknown {
  let view: { value: unknown } | undefined;
  const root = (): unknown => (view ??= { value: loaded() }).value;
  const unseen = (seen: () => unknown): boolean => root() !== null && seen() === undefined;

  const restore = (at: FieldShape, before: unknown, after: unknown, seen: () => unknown, path: FieldPath): unknown => {
    if (!hasUnknownFields(at, before)) return after;
    // The writer left this block as it read it, so the file's own text stays.
    if (!(at.kind === "object" && at.open) && !(at.kind === "record" && at.retiresRows) && seen() !== undefined && Bun.deepEquals(after, seen())) return before;
    if (at.kind === "array") return restoreList(at.element, before as unknown[], after, seen, path);
    if (!isRecord(before) || !isRecord(after)) return after;
    const result: JsonRecord = { ...after };
    for (const key of Object.keys(before)) {
      const child = childShape(at, key);
      const present = Object.hasOwn(after, key) && after[key] !== undefined;
      if (!child) {
        if (!present && at.kind === "object" && !at.open) setOwn(result, key, before[key]);
        continue;
      }
      const seenChild = (): unknown => ownValue(seen(), key);
      if (present) setOwn(result, key, restore(child, before[key], after[key], seenChild, [...path, key]));
      else if (hasUnknownFields(child, before[key]) && !(at.kind === "record" && at.retiresRows)
        && !(path.length === 0 && deleted?.has(key))
        && (unseen(seenChild) || (path.length === 0 && held?.has(key) === false))) {
        setOwn(result, key, before[key]);
      }
    }
    return result;
  };

  const restoreList = (element: FieldShape, before: unknown[], after: unknown, seen: () => unknown, path: FieldPath): unknown => {
    // An emptied list is a deletion of every entry.
    if (!Array.isArray(after) || after.length === 0) return after;
    const carriers = before.filter(item => hasUnknownFields(element, item));
    const ids = before.map(entryId);
    if (!carriers.every(item => ids.filter(id => id === entryId(item)).length === 1 && entryId(item) !== undefined)) {
      throw new ConfigUnknownFieldConflictError(formatFieldPath(path));
    }
    const result = [...after];
    for (const item of carriers) {
      const id = entryId(item)!;
      const index = result.findIndex(candidate => entryId(candidate) === id);
      const seenEntry = (): unknown => entryWithId(seen(), id);
      if (index >= 0) result[index] = restore(element, item, result[index], seenEntry, [...path, id]);
      // A list this build could not read at all was replaced as a whole.
      else if (Array.isArray(seen()) && unseen(seenEntry)) result.splice(before.indexOf(item), 0, item);
    }
    return result;
  };

  return restore(shape, raw, next, root, []);
}
