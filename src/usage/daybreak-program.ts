/** Canonical Codex requests can select Blue with a concrete model or the Daybreak alias. */
export interface DaybreakProgramFields {
  daybreakProgramOutcome?: "unconfirmed" | "confirmed_blue" | "reported_standard" | "conflicting";
}

/** A replacement gets its own verdict. Skipped candidates must leave the previous response intact. */
export function beginDaybreakObservation(target: DaybreakProgramFields, requestedBlue: boolean): void {
  if (requestedBlue) target.daybreakProgramOutcome = "unconfirmed";
  else if (target.daybreakProgramOutcome) delete target.daybreakProgramOutcome;
}

const RESPONSE_ENVELOPES = new Set([
  "response.created", "response.queued", "response.in_progress", "response.completed",
  "response.failed", "response.incomplete", "response.done",
]);

/** Persist a closed verdict; never retain arbitrary upstream strings. */
export function daybreakProgramFields(source: { daybreakProgramOutcome?: unknown }): DaybreakProgramFields {
  const value = source.daybreakProgramOutcome;
  if (value === "unconfirmed" || value === "confirmed_blue" || value === "reported_standard" || value === "conflicting") {
    return { daybreakProgramOutcome: value };
  }
  return {};
}

/** Inspect response metadata only. Tool and output events can contain caller-controlled objects. */
export function observeDaybreakProgram(target: DaybreakProgramFields, payload: object): void {
  const current = target.daybreakProgramOutcome;
  if (!current || current === "conflicting") return;
  const frame = payload as { type?: unknown; object?: unknown; response?: unknown };
  let source: unknown;
  if (frame.type === undefined && (frame.object === "response" || frame.object === "response.compaction")) source = frame;
  else if (typeof frame.type === "string" && RESPONSE_ENVELOPES.has(frame.type)) source = frame.response;
  if (!source || typeof source !== "object") return;
  const cyber = (source as { access_programs?: { cyber?: unknown } | null }).access_programs?.cyber;
  const observed = cyber === "daybreak_blue" ? "confirmed_blue" : cyber === "standard" ? "reported_standard" : undefined;
  if (observed) target.daybreakProgramOutcome = current === "unconfirmed" || current === observed ? observed : "conflicting";
}
