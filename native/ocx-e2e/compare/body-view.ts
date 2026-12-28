import type { JsonValue } from "../schema";
import type { MessageFacts, RunView } from "./allowlist";
import { escapePointerPart, viewJson } from "./json-view";
import { decodeUtf8, hasOneFraming, type HeaderField } from "./wire";

/**
 * Views show content without losing a byte. Each is an object with a format and a value. The two levels do not appear
 * in pointers, so a field of a body is at /client/t1/body/error/message, as a ledger entry names it.
 */

/** How to split a body into parts. */
export type BodyKind = "json" | "sse";

/** One line end. Every text matches in one way only, which keeps the patterns below fast. */
const LINE_END = "(?:\\r\\n|\\r(?!\\n)|\\n)";
/** An event ends at a blank line, also when the line ends differ. */
const BLANK_LINE = new RegExp(LINE_END + "{2}");
/** Extra blank lines belong to the event before them, so they do not shift the next one. */
const SSE_SPLIT = new RegExp("(?<=" + LINE_END + "{2})(?![\\r\\n])");
/** The last data line of an event, with everything around it. */
const SSE_EVENT = new RegExp("^((?:[^\\r\\n]*" + LINE_END + ")*?data: ?)([^\\r\\n]*)(" + LINE_END + "{2,})$");

export function bodyKind(contentType: string | null | undefined): BodyKind {
  return /^\s*text\/event-stream\s*(?:;|$)/i.test(contentType ?? "") ? "sse" : "json";
}

/** Where something sits in the normalized output, and what is known about its message. */
export interface Place {
  run: RunView;
  pointer: string;
  message?: MessageFacts | undefined;
}

const below = (place: Place, name: string | number): Place => ({ ...place, pointer: place.pointer + "/" + name });

/** Compact JSON as a tree, and any other text as one value. */
export function viewContent(text: string, { run, pointer, message }: Place): JsonValue {
  const json = viewJson(text, (inner, value) => run.value(pointer + inner, value, message));
  return (json as JsonValue | null) ?? { format: "text", value: run.value(pointer, text, message) };
}

export function viewBytes(bytes: Uint8Array, place: Place): JsonValue {
  const text = decodeUtf8(bytes);
  return text === null ? { format: "base64", value: Buffer.from(bytes).toString("base64") } : viewContent(text, place);
}

function viewEvent(part: string, place: Place): JsonValue {
  const match = SSE_EVENT.exec(part);
  const data = match && viewJson(match[2]!, (inner, value) => place.run.value(place.pointer + "/data" + inner, value, place.message));
  if (!match || !data) return { format: "text", value: place.run.value(place.pointer, part, place.message) };
  return { before: place.run.value(place.pointer + "/before", match[1]!), data: data as unknown as JsonValue, after: match[3]! };
}

/** The end marker of the OpenAI streams. It is apart from the events, so that -1 names the last real event. */
const DONE = /^data: ?\[DONE\][\r\n]*$/;

/** The body of an answer as fields of the answer: the events of a stream, or one body. */
export function viewAnswer(body: Uint8Array, kind: BodyKind, answer: Place): { [field: string]: JsonValue } {
  const text = decodeUtf8(body);
  if (text === null) return { body: viewBytes(body, below(answer, "body")) };
  if (kind === "json") return { body: viewContent(text, below(answer, "body")) };
  const parts = text === "" ? [] : text.split(SSE_SPLIT);
  const done = DONE.test(parts.at(-1) ?? "") ? parts.pop()! : null;
  return { events: parts.map((part, index) => viewEvent(part, below(answer, "events/" + index))), done: done === null ? null : { format: "text", value: done } };
}

/** The offsets at which the events of a stream are complete. Any other body has no parts. */
export function eventEnds(bytes: Uint8Array, kind: BodyKind): number[] {
  if (kind === "json") return [];
  let start = 0;
  return Buffer.from(bytes).toString("latin1").split(SSE_SPLIT).flatMap((part) => {
    const blankLine = BLANK_LINE.exec(part);
    const end = blankLine ? [start + blankLine.index + blankLine[0].length] : [];
    start += part.length;
    return end;
  });
}

/**
 * Headers by lowercase name, each with all its values in order. HTTP gives no meaning to the letter case of a name
 * or to the order of different names, and the HTTP libraries of the two engines always differ in them.
 */
export function viewHeaders(headers: readonly HeaderField[], { run, pointer, message }: Place): JsonValue {
  const facts = { ...message, hasOneFraming: hasOneFraming(headers) };
  const value = new Map<string, JsonValue[]>();
  for (const header of headers) {
    const name = header.name.toLowerCase();
    const seen = value.get(name) ?? [];
    const kept = run.header(pointer + "/" + escapePointerPart(name) + "/" + seen.length, header.value, facts);
    if (kept === undefined) continue;
    value.set(name, [...seen, kept]);
  }
  return { format: "headers", value: Object.fromEntries(value) };
}

/** Headers that an HTTP library handed over as a map, by lowercase name. Names that differ only in case are joined. */
export function viewHeaderMap(headers: Readonly<Record<string, string>>, { run, pointer, message }: Place): JsonValue {
  const joined = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    const earlier = joined.get(name);
    joined.set(name, earlier === undefined ? value : earlier + ", " + value);
  }
  const facts = { ...message, hasOneFraming: hasOneFraming(Object.keys(headers).map((name) => ({ name, value: "" }))) };
  return {
    format: "headers",
    value: Object.fromEntries([...joined].flatMap(([name, value]) => {
      const kept = run.header(pointer + "/" + escapePointerPart(name), value, facts);
      return kept === undefined ? [] : [[name, kept]];
    })),
  };
}
