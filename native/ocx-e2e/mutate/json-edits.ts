import { escapePointerPart } from "../compare/json-view";

export type JsonEditKind = "value" | "delete" | "key-order" | "number-format";
export interface JsonEdit {
  kind: JsonEditKind;
  /** Where the comparator has to report the edit, below the place of the document. */
  pointer: string;
  /** The whole document with this one change. */
  text: string;
}

/** Another value of the same type where the type has one. */
export function changed(value: unknown): unknown {
  if (typeof value === "string") return value + "~";
  if (typeof value === "number") return value + 1;
  if (typeof value === "boolean") return !value;
  if (Array.isArray(value)) return ["added"];
  return value === null ? "added" : { added: null };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Compact JSON in which the value at one pointer is replaced by a text. */
function render(value: unknown, pointer: string, at: string, text: string): string {
  if (pointer === at) return text;
  if (Array.isArray(value)) return "[" + value.map((item, index) => render(item, pointer + "/" + index, at, text)).join(",") + "]";
  if (!isObject(value)) return JSON.stringify(value);
  return "{" + Object.entries(value).map(([key, item]) => JSON.stringify(key) + ":" + render(item, pointer + "/" + escapePointerPart(key), at, text)).join(",") + "}";
}

/** Every value changed, every key deleted, every object with its first key last and every whole number spelled as 1.0, one at a time. */
export function jsonEdits(document: string): JsonEdit[] {
  const root: unknown = JSON.parse(document);
  // A document that is written differently would change in more than one place.
  if (JSON.stringify(root) !== document) throw new Error("Only compact JSON can be edited in one place: " + document.slice(0, 80));
  const edits: JsonEdit[] = [];
  const visit = (value: unknown, pointer: string): void => {
    const add = (kind: JsonEditKind, place: string, text: string) => edits.push({ kind, pointer: place, text: render(root, "", pointer, text) });
    const children = Array.isArray(value) ? value.map((item, index) => [String(index), item] as const) : isObject(value) ? Object.entries(value) : [];
    if (children.length === 0) {
      add("value", pointer, JSON.stringify(changed(value)));
      if (Number.isInteger(value)) add("number-format", pointer, value + ".0");
      return;
    }
    if (isObject(value)) {
      for (const [key] of children) {
        add("delete", pointer + "/" + escapePointerPart(key), JSON.stringify(Object.fromEntries(children.filter(([name]) => name !== key))));
      }
      const [first, ...others] = children;
      if (others.length > 0) add("key-order", "/keyOrder/" + escapePointerPart(pointer), JSON.stringify(Object.fromEntries([...others, first!])));
    }
    for (const [key, item] of children) visit(item, pointer + "/" + escapePointerPart(key));
  };
  visit(root, "");
  return edits;
}
