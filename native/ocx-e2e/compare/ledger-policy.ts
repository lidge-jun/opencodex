import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "../schema";
import { hasRunToken } from "./allowlist";
import type { Difference, Observation } from "./diff";
import { viewJson } from "./json-view";

/** Such as error, last_error and upstreamError, but not terror. */
const ERROR_FIELD = /^errors?$|_errors?$|[a-z]Errors?$/;
/** Fields that hold a sentence for a person. Everything else is read by programs. */
const WORDING_FIELD = /^(?:message|details?|description|title|warning|hint)$/;
/** Headers that only name the software that answered. */
const WORDING_HEADER = /^(?:server|via|x-powered-by)$/i;

const LOST = "Rust must not lose a field, a header or an event";

/** A number or string in an unusual spelling is one value, see json-view.ts. */
function isObject(value: JsonValue): boolean {
  return typeof value === "object" && value !== null && !("$number" in value) && !("$string" in value);
}

const isBlank = (value: JsonValue): boolean => typeof value === "string" && value.trim() === "";

/** Rust has nothing, null, blank text, or something without the parts that TypeScript has. */
function losesData(ts: Observation, rust: Observation): boolean {
  if (ts.type === "absent") return false;
  if (rust.type === "absent" || (typeof rust.value === "string" && rust.value.trim() === "" && !isBlank(ts.value))) return true;
  return (rust.value === null && ts.value !== null) || (isObject(ts.value) && (!isObject(rust.value) || Array.isArray(ts.value) !== Array.isArray(rust.value)));
}

/** Whether a text that starts like JSON means something else in Rust. Only the order of its keys may differ. */
function losesEmbeddedJson(ts: string, rust: string): boolean {
  if (!/^\s*[{[]/.test(ts)) return false;
  const [before, after] = [ts, rust].map((text) => viewJson(text, (_pointer, value) => value));
  return !before || !after || !isDeepStrictEqual(before.value, after.value);
}

/** The lines before the data of an event that mean something. Comments do not. */
function meaningfulLines(before: string): string[] {
  return before.replace(/data: ?$/, "").split(/[\r\n]+/).filter((line) => line !== "" && !line.startsWith(":"));
}

/** Whether a place in the normalized output holds wording. A new kind of place holds none until it is added here. */
function isWording(pointer: string, ts: string, rust: string): boolean {
  const [section, group, ...rest] = pointer.split("/").slice(1).map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  // A list of messages counts like one message.
  const names = rest.filter((part) => !/^\d+$/.test(part));
  const last = names.at(-1) ?? "";
  // One word alone, such as invalid_grant, can be a code.
  const isText = (WORDING_FIELD.test(last) || ERROR_FIELD.test(last)) && [ts, rust].every((text) => /\S\s+\S/.test(text));
  if (section === "management") return group === "logs" && isText;
  if (section === "dashboard") return group === "reads" && rest[1] === "body" && isText;
  if (section === "state") return ((rest[0] === "values" && rest.length > 2) || (rest[0] === "api" && rest[2] === "body")) && isText;
  if (section !== "client") return false;
  const [field, , part] = rest;
  // The protocol and the status have to match, only the reason phrase is wording.
  if (field === "statusLine") return /^\S+ \d{3}/.exec(ts)?.[0] === /^\S+ \d{3}/.exec(rust)?.[0];
  if (names.includes("headers")) return WORDING_HEADER.test(rest[rest.indexOf("headers") + 1] ?? "") && (field === "headers" || field === "interim");
  if (field === "events" && part === "after") return true;
  if (field === "events" && part === "before") return isDeepStrictEqual(meaningfulLines(ts), meaningfulLines(rust));
  return (field === "body" || (field === "events" && part === "data")) && isText && names.some((name) => ERROR_FIELD.test(name));
}

/**
 * Why no ledger entry may excuse this difference, or null when one may. It judges what the engines really sent, so a
 * wide pattern in an entry excuses nothing more. Only wording may differ: the sentences of an error or a dashboard
 * answer, the reason phrase of a status, the spacing and comments between events, and the name of the server software. Everything
 * else has to be fixed. Whether a secret leaks is checked apart from this, in secrets.ts.
 */
export function neverExcusable({ pointer, a: ts, b: rust, isOrder, isWhole }: Difference): string | null {
  if (losesData(ts, rust)) return LOST;
  if (isOrder || ts.type === "absent" || rust.type === "absent" || typeof ts.value !== "string" || typeof rust.value !== "string") {
    return "an entry can only describe two texts";
  }
  if (isWhole) return "it covers a whole body or event";
  // One side passed the check of its rule and the other did not, such as a wrong port or proof.
  if (hasRunToken(ts.value) || hasRunToken(rust.value)) return "a value that belongs to the run must be the right one";
  if (losesEmbeddedJson(ts.value, rust.value)) return "it covers JSON inside a string, where a field can be lost";
  return isWording(pointer, ts.value, rust.value) ? null : "only wording may differ";
}
