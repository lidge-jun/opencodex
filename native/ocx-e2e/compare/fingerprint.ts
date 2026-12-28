import { createHash } from "node:crypto";
import type { JsonValue } from "../schema";
import { isTimingToken } from "./allowlist";
import type { Difference, Observation } from "./diff";

/**
 * - order: the same keys in another order.
 * - number, escape: the same value in another spelling, such as 42.0 and 42.
 * - missing, extra: only TypeScript has it, only Rust has it.
 * - timing: a clock value or duration that the run cannot explain, or another order of bytes and checkpoints.
 * - value: anything else.
 */
export type DiffClass = "order" | "number" | "escape" | "missing" | "extra" | "value" | "timing";

/** The text a side had on the wire, as far as the view still shows it. */
function wireText(side: Observation, escaped: boolean): string {
  if (side.type === "absent") return "";
  const spelled = spelling(side.value);
  if (spelled) return spelled.text;
  return typeof side.value === "string" && !escaped ? side.value : JSON.stringify(side.value);
}

function parsesAs(type: "number" | "string", text: string): boolean {
  try {
    return typeof JSON.parse(text) === type;
  } catch {
    return false;
  }
}

/** null also for a marker with other content. Somebody can write one into a ledger, but no output contains it. */
function spelling(value: JsonValue): { kind: "number" | "escape"; text: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { $number: number, $string: string } = value;
  if (typeof number === "string" && parsesAs("number", number)) return { kind: "number", text: number };
  if (typeof string === "string" && parsesAs("string", string)) return { kind: "escape", text: string };
  return null;
}

/** A decimal number without its spelling: sign, digits and exponent. JSON.parse would round large ones. */
function exactNumber(text: string): string {
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text) ?? [];
  const digits = (whole + fraction).replace(/^0+/, "");
  const trimmed = digits.replace(/0+$/, "");
  return trimmed === "" ? "0" : sign + trimmed + "e" + (BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - trimmed.length));
}

/** The kind of spelling when both sides mean the same, otherwise null. */
export function sameMeaning(ts: JsonValue, rust: JsonValue): "number" | "escape" | null {
  const [left, right] = [spelling(ts), spelling(rust)];
  if (!left && !right) return null;
  const isKind = (value: JsonValue, spelled: ReturnType<typeof spelling>, kind: "number" | "escape") =>
    spelled ? spelled.kind === kind : typeof value === (kind === "number" ? "number" : "string");
  if (isKind(ts, left, "number") && isKind(rust, right, "number")) {
    return exactNumber(left?.text ?? String(ts)) === exactNumber(right?.text ?? String(rust)) ? "number" : null;
  }
  if (isKind(ts, left, "escape") && isKind(rust, right, "escape")) {
    return (left ? JSON.parse(left.text) : ts) === (right ? JSON.parse(right.text) : rust) ? "escape" : null;
  }
  return null;
}

export function classify({ pointer, a: ts, b: rust, isOrder }: Difference): DiffClass {
  if (isOrder) return "order";
  if (/^\/(?:timeline|client\/[^/]+\/progress)\//.test(pointer)) return "timing";
  if (rust.type === "absent") return "missing";
  if (ts.type === "absent") return "extra";
  if (isTimingToken(ts.value) || isTimingToken(rust.value)) return "timing";
  return sameMeaning(ts.value, rust.value) ?? "value";
}

/** The point of a request at which a difference shows. */
function stageOf(pointer: string): string {
  const [top = "", second = "", third = ""] = pointer.split("/").slice(1);
  if (top === "client") return "down.events";
  if (top === "upstream") return "up.request";
  if (top === "management") return second === "logs" || second === "usageTotals" ? "usage.row" : "end.settle";
  if (top === "dashboard") return "state.diff";
  if (top !== "state") return "run";
  if (third === "values" && pointer.includes("usage.jsonl")) return "usage.row";
  return third === "processes" || third === "listening" || third === "sockets" ? "end.settle" : "state.diff";
}

/**
 * stage|piece|firstDiffByte|lenDelta|diffClass, for example up.request|/upstream/p1/0/body/temperature|2|-2|number.
 * It names the kind of difference and is the same in every run. Side a of the difference is TypeScript. The length counts UTF-8 bytes, Rust minus TypeScript.
 * It does not contain the values, so a ledger entry is found by its place and patterns and not by this.
 */
export function fingerprint(difference: Difference): string {
  const { pointer, a: ts, b: rust } = difference;
  const escaped = [ts, rust].some((side) => side.type === "value" && spelling(side.value)?.kind === "escape");
  const [a, b] = [Buffer.from(wireText(ts, escaped)), Buffer.from(wireText(rust, escaped))];
  let first = 0;
  while (first < a.length && first < b.length && a[first] === b[first]) first++;
  return [stageOf(pointer), pointer.replaceAll("%", "%25").replaceAll("|", "%7C"), first, b.length - a.length, classify(difference)].join("|");
}

/** A short hash of what an engine has at a place, for lists that must not hold the value itself. */
export function digest(side: Observation): string {
  return side.type === "absent" ? "absent" : createHash("sha256").update(JSON.stringify(side.value)).digest("hex").slice(0, 12);
}
