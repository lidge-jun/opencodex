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
 * Messages name key paths, never values and never the account, device or list row a path goes through.
 */
import * as z from "zod/v4";
import { redactSecretString } from "../lib/redact";

interface CaughtShape {
  /** The schema puts a substitute, or nothing, in place of a value that does not parse. */
  readonly caught?: boolean;
}

export type FieldShape =
  | { readonly kind: "leaf" }
  | CaughtShape & { readonly kind: "array"; readonly element: FieldShape }
  | CaughtShape & {
    readonly kind: "record";
    readonly value: FieldShape;
    /** The load drops a whole row only to retire it, so a missing row never comes back. */
    readonly retiresRows?: boolean;
    /** Rows are named by provider, model or combo. Other row names can be account ids and are never printed. */
    readonly printsRowNames?: boolean;
  }
  | CaughtShape & {
    readonly kind: "object";
    readonly fields: ReadonlyMap<string, FieldShape>;
    /** Unknown keys survive the parse, so memory already carries them. */
    readonly open: boolean;
    /** An unknown key costs at most this block when it is read, so the load leaves it in place. */
    readonly contained?: boolean;
    /** The schema rejects an unknown key, where zod's default mode only drops it. */
    readonly strict?: boolean;
    /** The server writes this block by itself. A changed one replaces the block of the file as a whole. */
    readonly serverState?: boolean;
    /** On load, a block with an unknown key moves as a whole under this key, where ignoring the unknown key is unsafe. */
    readonly unreadableUnder?: string;
  };
export type ObjectShape = Extract<FieldShape, { kind: "object" }>;
type FieldPath = readonly (string | number)[];
type JsonRecord = Record<string, unknown>;

const LEAF: FieldShape = { kind: "leaf" };

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The same shape, but a block with an unknown key loads as `{ [key]: block }`. The reader has to refuse
 * that, an edit of it is refused, and a save keeps the block of the file.
 */
export function unreadableUnder(shape: ObjectShape, key: string): ObjectShape {
  return { ...shape, contained: true, strict: true, caught: true, unreadableUnder: key };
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
  return { kind: "object", open: shapes.some(shape => shape.open), contained: shapes.some(shape => shape.contained), strict: shapes.some(shape => shape.strict), fields };
}

/** The same shape with every closed object in it marked as contained, or as not contained. */
export function withContained(shape: FieldShape, contained: boolean): FieldShape {
  if (shape.kind === "leaf") return shape;
  if (shape.kind === "array") return { ...shape, element: withContained(shape.element, contained) };
  if (shape.kind === "record") return { ...shape, value: withContained(shape.value, contained) };
  return { ...shape, contained, fields: new Map([...shape.fields].map(([key, field]) => [key, withContained(field, contained)])) };
}

/** The same shape with every closed object in it marked as state the server writes by itself. */
export function withServerState(shape: FieldShape): FieldShape {
  if (shape.kind === "leaf") return shape;
  if (shape.kind === "array") return { ...shape, element: withServerState(shape.element) };
  if (shape.kind === "record") return { ...shape, value: withServerState(shape.value) };
  return { ...shape, serverState: true };
}

/** Read the key structure out of a zod schema. Anything without one is a leaf. */
export function shapeOfSchema(schema: z.ZodType): FieldShape {
  const def = (schema as unknown as { _zod: { def: Record<string, unknown> & { type: string } } })._zod.def;
  if (def.type === "object") {
    const catchall = def.catchall as z.ZodType | undefined;
    const open = catchall !== undefined && (catchall as unknown as { _zod: { def: { type: string } } })._zod.def.type !== "never";
    // Without a catchall the parse drops the unknown keys by itself.
    return { kind: "object", open, contained: catchall === undefined, strict: catchall !== undefined && !open, fields: new Map(Object.entries(def.shape as Record<string, z.ZodType>)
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
  return def.type === "catch" && inner.kind !== "leaf" ? { ...withContained(inner, true), caught: true } as FieldShape : inner;
}

/** Vendor keys without a rule in the shared redactor, and long mixed-case names with digits. */
const KEY_LIKE_NAME = /^(?=.{20})(?:AIza|xai-|gsk_)|^(?=.{24})(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[\w-]+$/;
/** A UUID or an email address, which is what accounts are called. */
const IDENTITY_LIKE_NAME = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const HIDDEN_ROW = "*";

/** A key name comes from the file and can be a pasted secret, an identity or hold control characters. */
function formatName(name: string): string {
  const text = redactSecretString(name);
  const safe = KEY_LIKE_NAME.test(text) || IDENTITY_LIKE_NAME.test(text) ? "[REDACTED]" : text;
  return /^[\w@/:+\[\]-]+$/.test(safe) ? safe : JSON.stringify(safe);
}

function childShape(shape: FieldShape, key: string): FieldShape | undefined {
  if (shape.kind === "record") return shape.value;
  return shape.kind === "object" ? shape.fields.get(key) : undefined;
}

/**
 * A path of `raw` for a message. A list entry shows as its position, and a row shows its name only in a
 * map that says its names are printable.
 */
export function formatFieldPath(shape: FieldShape, raw: unknown, path: FieldPath): string {
  let at: FieldShape | undefined = shape;
  let value = raw;
  return path.map(segment => {
    if (at?.kind === "array") {
      const index: number = typeof segment === "number" ? segment : Array.isArray(value) ? value.findIndex(item => entryId(item) === segment) : -1;
      at = at.element;
      value = Array.isArray(value) ? value[index] : undefined;
      return index < 0 ? HIDDEN_ROW : String(index);
    }
    const key = String(segment);
    const hidden = at?.kind === "record" && !at.printsRowNames;
    at = at && childShape(at, key);
    value = ownValue(value, key);
    return hidden ? HIDDEN_ROW : formatName(key);
  }).join(".");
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

/** The printable path of every unknown key of a closed object. Rows with a hidden name share one path. */
export function unknownFieldPaths(shape: FieldShape, raw: unknown): string[] {
  const found = new Set<string>();
  const walk = (at: FieldShape, value: unknown, path: FieldPath): void => {
    if (!hasUnknownFields(at, value)) return;
    if (at.kind === "array") (value as unknown[]).forEach((item, index) => walk(at.element, item, [...path, index]));
    else for (const [key, item] of Object.entries(value as JsonRecord)) {
      const child = childShape(at, key);
      if (child) walk(child, item, [...path, key]);
      else if (at.kind === "object" && !at.open) found.add(formatFieldPath(shape, raw, [...path, key]));
    }
  };
  walk(shape, raw, []);
  return [...found];
}

/** Remove the unknown keys that are not contained from a parsed document, in place. */
export function stripUnknownFields(shape: FieldShape, value: unknown): void {
  if (shape.kind === "array") {
    if (Array.isArray(value)) for (const item of value) stripUnknownFields(shape.element, item);
    return;
  }
  if (shape.kind === "leaf" || !isRecord(value)) return;
  if (shape.kind === "object" && shape.unreadableUnder && hasUnknownFields(shape, value)) {
    const block = { ...value };
    for (const key of Object.keys(value)) delete value[key];
    value[shape.unreadableUnder] = block;
    return;
  }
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

/** The edit would be saved into a block this build then reads as unset, so it would not take effect. */
export class ConfigUnreadableBlockError extends Error {
  readonly code = "CONFIG_UNREADABLE_BLOCK";
  readonly #path: FieldPath;
  /** `name` is the printable form of `path`, see `formatFieldPath`. */
  constructor(path: FieldPath, name: string) {
    super(`config write refused: ${name} holds fields this OpenCodex does not know, so a change to it would not take effect. Nothing was saved. `
      + (path.length === 1 ? `To replace the block, first remove it with: ocx config unset ${name}` : "To replace the block, first remove it from config.json."));
    this.name = "ConfigUnreadableBlockError";
    this.#path = path;
  }
  /** The real keys, which can be account ids. Private, so that printing the error does not show them. */
  get path(): FieldPath { return this.#path; }
}

/** Whether an unknown key that the load leaves in place is somewhere in the value. */
function holdsContainedField(shape: FieldShape, value: unknown): boolean {
  if (shape.kind === "array") return Array.isArray(value) && value.some(item => holdsContainedField(shape.element, item));
  if (shape.kind === "leaf" || !isRecord(value) || (shape.kind === "object" && shape.serverState)) return false;
  return Object.keys(value).some(key => {
    const child = childShape(shape, key);
    return child ? holdsContainedField(child, value[key]) : shape.kind === "object" && !shape.open && shape.contained === true;
  });
}

/** Whether an unknown key makes the schema reject the value, up to the next place that catches it. */
function rejectsUnknownField(shape: FieldShape, value: unknown): boolean {
  if (shape.kind === "array") return Array.isArray(value) && value.some(item => rejectsUnknownField(shape.element, item));
  if (shape.kind === "leaf" || !isRecord(value)) return false;
  return Object.keys(value).some(key => {
    const child = childShape(shape, key);
    if (!child) return shape.kind === "object" && shape.strict === true && shape.contained === true;
    return !(child.kind !== "leaf" && child.caught) && rejectsUnknownField(child, value[key]);
  });
}

/** Assigning `__proto__` would call its setter, so every restored key is defined instead. */
function setOwn(target: JsonRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function ownValue(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/** The id of a list entry. The schemas trim ids, so an id in the file is compared in the same form. */
export function entryId(value: unknown): string | undefined {
  const id = ownValue(value, "id");
  return typeof id === "string" ? id.trim() || undefined : undefined;
}

function entryWithId(value: unknown, id: string): unknown {
  return Array.isArray(value) ? value.find(item => entryId(item) === id) : undefined;
}

/** The value at a path, where a list entry is named by its id. */
export function valueAtPath(root: unknown, path: FieldPath): unknown {
  return path.reduce((at: unknown, key) => Array.isArray(at) ? entryWithId(at, String(key)) : ownValue(at, String(key)), root);
}

export interface RestoreUnknownFieldsOptions {
  /** This build's own reading of `raw`, or null when it has none. Called only when needed. */
  loaded: () => unknown;
  /** Top-level keys the writer deleted explicitly. */
  deleted?: ReadonlySet<string>;
  /** Top-level keys the writer ever held. A key outside it was added to the file behind its back. */
  held?: ReadonlySet<string>;
  /** See `removedBlocks`. */
  removed?: ReadonlySet<string>;
}

/** This build's reading of a value inside the file. Null at the root means it has none. */
type Reading = () => unknown;

/** The load put nothing, or a substitute, in place of this block because of an unknown field. */
function isUnreadable(shape: FieldShape, before: unknown, seen: Reading): boolean {
  return holdsContainedField(shape, before)
    && (seen() === undefined || (shape.kind !== "leaf" && shape.caught === true && rejectsUnknownField(shape, before)));
}

/**
 * Refuse a value for a block of `raw` this build cannot read. The unknown fields stay in the file, so
 * the next load would drop the value again. `touched` tells whether the writer changed the value at a
 * path. A writer that does not know is taken to have changed all of them.
 */
export function assertReadableEdits(
  shape: FieldShape, raw: unknown, next: unknown, loaded: () => unknown, touched: (path: FieldPath, value: unknown) => boolean = () => true,
): void {
  if (!holdsContainedField(shape, raw)) return;
  const root = loaded();
  if (root === null) return;
  const refuse = (path: FieldPath): never => { throw new ConfigUnreadableBlockError(path, formatFieldPath(shape, raw, path)); };
  const walk = (at: FieldShape, before: unknown, after: unknown, seen: Reading, path: FieldPath): void => {
    if (!holdsContainedField(at, before)) return;
    if (at.kind === "array") {
      if (Array.isArray(before)) for (const item of before) {
        const id = entryId(item);
        const entry = id === undefined ? undefined : entryWithId(after, id);
        if (entry === undefined || !holdsContainedField(at.element, item)) continue;
        // The load left the whole entry out, so no part of it can be edited.
        if (entryWithId(seen(), id!) === undefined && touched([...path, id!], entry)) refuse([...path, id!]);
        walk(at.element, item, entry, () => entryWithId(seen(), id!), [...path, id!]);
      }
      return;
    }
    if (!isRecord(before) || !isRecord(after)) return;
    for (const key of Object.keys(before)) {
      const child = childShape(at, key);
      const value = ownValue(after, key);
      if (!child || value === undefined) continue;
      const seenChild = (): unknown => ownValue(seen(), key);
      if (!isUnreadable(child, before[key], seenChild)) walk(child, before[key], value, seenChild, [...path, key]);
      else if (!Bun.deepEquals(value, seenChild()) && touched([...path, key], value)) refuse([...path, key]);
    }
  };
  walk(shape, raw, next, () => root, []);
}

/**
 * The paths of blocks and list entries with unknown fields that the writer held and then removed. The
 * load may have left them out of this build's reading, so their absence there says nothing.
 */
export function removedBlocks(shape: FieldShape, raw: unknown, held: unknown, next: unknown): Set<string> {
  const removed = new Set<string>();
  const walk = (at: FieldShape, before: unknown, had: unknown, has: unknown, path: FieldPath): void => {
    if (had === undefined || !hasUnknownFields(at, before)) return;
    if (has === undefined) removed.add(blockKey(path));
    else if (at.kind === "array") {
      const rows = before as unknown[];
      const known = new Set(rows.map(entryId));
      const gone = (Array.isArray(had) ? had : []).some(row => !known.has(entryId(row)) && entryWithId(has, entryId(row) ?? "") === undefined);
      // The load gives a row without an id one of its own, so nothing says which row of the file it was.
      if (gone && rows.some(item => entryId(item) === undefined && hasUnknownFields(at.element, item))) throw new ConfigUnknownFieldConflictError(formatFieldPath(shape, raw, path));
      for (const item of rows) {
        const id = entryId(item);
        if (id !== undefined) walk(at.element, item, entryWithId(had, id), entryWithId(has, id), [...path, id]);
      }
    } else for (const [key, item] of Object.entries(before as JsonRecord)) {
      const child = childShape(at, key);
      if (child) walk(child, item, ownValue(had, key), ownValue(has, key), [...path, key]);
    }
  };
  walk(shape, raw, held, next, []);
  return removed;
}

export function blockKey(path: FieldPath): string {
  return JSON.stringify(path.map(String));
}

/**
 * Return `next` with the fields of `raw` this build does not know. Neither input is modified.
 *
 * A block that `next` lacks comes back only when the load dropped it as well: the writer never saw
 * it, so its absence is not a deletion. `assertReadableEdits` comes first, so a value for a block the
 * load could not read is not an edit here, and the block of the file stays. Entries of a list are
 * matched by `id`.
 */
export function restoreUnknownFields(
  shape: FieldShape, raw: unknown, next: unknown, { loaded, deleted, held, removed }: RestoreUnknownFieldsOptions,
): unknown {
  let view: { value: unknown } | undefined;
  const root = (): unknown => (view ??= { value: loaded() }).value;
  const removedWithin = (path: FieldPath): boolean => {
    const prefix = blockKey(path).slice(0, -1);
    return removed !== undefined && [...removed].some(key => key.startsWith(prefix));
  };
  const unseen = (seen: () => unknown): boolean => root() !== null && seen() === undefined;

  const restore = (at: FieldShape, before: unknown, after: unknown, seen: () => unknown, path: FieldPath): unknown => {
    if (!hasUnknownFields(at, before)) return after;
    // The writer left this block as it read it, so the file's own text stays.
    if (!removedWithin(path) && !(at.kind === "object" && at.open) && !(at.kind === "record" && at.retiresRows) && seen() !== undefined && Bun.deepEquals(after, seen())) return before;
    // The unknown fields described the state that is replaced here.
    if (at.kind === "object" && at.serverState) return after;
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
      if (present && root() !== null && isUnreadable(child, before[key], seenChild)) setOwn(result, key, before[key]);
      else if (present) setOwn(result, key, restore(child, before[key], after[key], seenChild, [...path, key]));
      else if (hasUnknownFields(child, before[key]) && !(at.kind === "record" && at.retiresRows)
        && !(path.length === 0 && deleted?.has(key)) && !removed?.has(blockKey([...path, key]))
        && (unseen(seenChild) || (path.length === 0 && held?.has(key) === false))) {
        setOwn(result, key, before[key]);
      }
    }
    return result;
  };

  const restoreList = (element: FieldShape, before: unknown[], after: unknown, seen: () => unknown, path: FieldPath): unknown => {
    if (!Array.isArray(after)) return after;
    // An emptied list is a deletion of every entry the writer saw. The load may have left others out.
    const visible = seen();
    if (after.length === 0 && !(Array.isArray(visible) && visible.length < before.length)) return after;
    const carriers = before.filter(item => hasUnknownFields(element, item));
    const ids = before.map(entryId);
    if (!carriers.every(item => ids.filter(id => id === entryId(item)).length === 1 && entryId(item) !== undefined)) {
      throw new ConfigUnknownFieldConflictError(formatFieldPath(shape, raw, path));
    }
    const result = [...after];
    for (const item of carriers) {
      const id = entryId(item)!;
      const index = result.findIndex(candidate => entryId(candidate) === id);
      const seenEntry = (): unknown => entryWithId(seen(), id);
      if (index >= 0) result[index] = restore(element, item, result[index], seenEntry, [...path, id]);
      // A list this build could not read at all was replaced as a whole.
      else if (Array.isArray(seen()) && unseen(seenEntry) && !removed?.has(blockKey([...path, id]))) result.splice(before.indexOf(item), 0, item);
    }
    return result;
  };

  return restore(shape, raw, next, root, []);
}
