import type { JsonValue } from "../schema";
import { escapePointerPart } from "./json-view";

/** What one engine has at a place. */
export type Observation = { type: "absent" } | { type: "value"; value: JsonValue };

/** One place where the two normalized outputs differ. */
export interface Difference {
  /** RFC 6901 JSON Pointer, as a ledger entry writes it. Views do not add a level, see body-view.ts. */
  pointer: string;
  a: Observation;
  b: Observation;
  /** Both sides are lists of keys: those of b in their order, and those of them that a has. */
  isOrder: boolean;
  /** The place holds a whole body, event or stored file, and not a part of one. */
  isWhole: boolean;
  /** The segments of the pointer that name the last item of a list. A ledger entry may write them as -1. */
  lastItems: readonly number[];
}

type JsonRecord = { [key: string]: JsonValue };
type View = { format: string; value: JsonValue; keyOrder?: { [place: string]: string[] } };

function isObject(value: JsonValue | undefined): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function observe(value: JsonValue | undefined): Observation {
  return value === undefined ? { type: "absent" } : { type: "value", value };
}

/** Engine data only ever sits below the value of a view, so it cannot imitate one. */
function isView(value: JsonValue | undefined): value is JsonRecord & View {
  return isObject(value) && typeof value.format === "string" && "value" in value;
}

/** A number or string in an unusual spelling, see json-view.ts. It is one value. */
function isSpelled(value: JsonRecord): boolean {
  return "$number" in value || "$string" in value;
}

/** The keys of the object at a JSON Pointer, or null when there is none. */
function keysAt(value: JsonValue, place: string): string[] | null {
  let inner: JsonValue | undefined = value;
  for (const part of place.split("/").slice(1).map((text) => text.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (Array.isArray(inner)) inner = inner[Number(part)];
    else inner = isObject(inner) && Object.hasOwn(inner, part) ? inner[part] : undefined;
  }
  return isObject(inner) && !isSpelled(inner) ? Object.keys(inner) : null;
}

interface At {
  pointer: string;
  /** Whether the value comes from an engine, so that its field names mean nothing here. */
  isEngineData: boolean;
  isWhole: boolean;
  lastItems: readonly number[];
}

/** Every difference between two normalized outputs, in a fixed order. */
export function findDifferences(a: JsonValue, b: JsonValue): Difference[] {
  const out: Difference[] = [];
  const walk = (left: JsonValue | undefined, right: JsonValue | undefined, at: At): void => {
    if (left === right) return;
    const report = () => {
      const { pointer, isWhole, lastItems } = at;
      out.push({ pointer, a: observe(left), b: observe(right), isOrder: false, isWhole, lastItems });
    };
    if (!at.isEngineData && (isView(left) || isView(right))) {
      // Two formats, such as JSON and plain text, have no parts in common. They are one difference.
      if (!isView(left) || !isView(right) || left.format !== right.format) return report();
      walk(left.value, right.value, { ...at, isEngineData: true, isWhole: true });
      walkKeyOrder(at, left, right);
      return;
    }
    const inside = (part: string, isLast = false): At => ({
      ...at, pointer: at.pointer + "/" + escapePointerPart(part), isWhole: false,
      lastItems: isLast ? [...at.lastItems, at.pointer.split("/").length] : at.lastItems,
    });
    if (Array.isArray(left) && Array.isArray(right)) {
      const length = Math.max(left.length, right.length);
      for (let index = 0; index < length; index++) {
        walk(left[index], right[index], inside(String(index), index === length - 1));
      }
      return;
    }
    if (!isObject(left) || !isObject(right)) return report();
    if (isSpelled(left) || isSpelled(right)) {
      if (JSON.stringify(left) !== JSON.stringify(right)) report();
      return;
    }
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      const own = (side: JsonRecord) => (Object.hasOwn(side, key) ? side[key] : undefined);
      walk(own(left), own(right), inside(key));
    }
  };
  /**
   * The keys of an object in b against those that it shares with a. So the place of a key that only b has counts, and
   * a key that only a has is reported once, with its value.
   */
  const walkKeyOrder = ({ pointer, lastItems }: At, left: View, right: View): void => {
    for (const [place, keys] of Object.entries(right.keyOrder ?? {}).sort(([one], [other]) => (one < other ? -1 : 1))) {
      const before = left.keyOrder?.[place] ?? keysAt(left.value, place);
      const present = new Set(keys);
      // An object that only b has is reported with its value, which keeps the order of all keys but numbers.
      const expected = before?.filter((key) => present.has(key)) ?? keysAt(right.value, place)!;
      if (JSON.stringify(expected) === JSON.stringify(keys)) continue;
      out.push({ pointer: pointer + "/keyOrder/" + escapePointerPart(place), a: observe(expected), b: observe(keys), isOrder: true, isWhole: false, lastItems });
    }
  };
  walk(a, b, { pointer: "", isEngineData: false, isWhole: false, lastItems: [] });
  return out;
}
