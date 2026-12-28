import { isDeepStrictEqual } from "node:util";
import { parseSseText } from "../verifier/sse-spec-parser";

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value);

/** The last events of the OpenAI Responses, Anthropic Messages and error streams. */
const TERMINAL_TYPES: ReadonlySet<string> = new Set([
  "response.completed", "response.failed", "response.incomplete", "response.cancelled", "response.done", "message_stop", "error",
]);

/** Chat Completions and Gemini mark the end of an answer inside a choice or candidate. */
function finishReasons(data: JsonRecord): string[] {
  const parts = [data.choices, data.candidates].flatMap((list) => (Array.isArray(list) ? list : [])).filter(isRecord);
  return parts.flatMap((part) => [part.finish_reason, part.finishReason]).filter((reason) => typeof reason === "string").map((reason) => "finish " + reason);
}

/** Every event that ends something, in order. */
export function streamEnds(text: string): string[] {
  return parseSseText(text).events.flatMap((event) => {
    if (event.data.trim() === "[DONE]") return ["[DONE]"];
    const type = event.json && typeof event.json.type === "string" ? event.json.type : event.event;
    // A client may go by the name of the event or by the type in its data, so both count.
    const name = event.event === type ? type : type + " in event " + event.event;
    return [...(TERMINAL_TYPES.has(type) || TERMINAL_TYPES.has(event.event) ? [name] : []), ...finishReasons(event.json ?? {})];
  });
}

/** Streams that end differently are never excused, however the ledger pins the events themselves. */
export function streamEndProblem(place: string, a: readonly string[], b: readonly string[]): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  const [left, right] = [a, b].map((ends) => ends.map((end) => JSON.stringify(end)).join(", ") || "nothing");
  return [place + " ends differently: " + left + " and " + right];
}
