/** One terminal classification for a finished logical request, and the counts that go with it. */
import type { RequestSpendTotals } from "./telemetry-contract";

/** Ordered by how much of an answer the caller received. */
export const REQUEST_OUTCOME_CLASSES = Object.freeze([
  /** A terminal event settled the turn and the caller received the answer. */
  "completed",
  /** The turn ended without an answer. */
  "failed",
  /** The turn produced part of an answer and stopped. */
  "incomplete",
  /** The caller went away before the turn finished. */
  "aborted",
] as const);

export type RequestOutcomeClass = typeof REQUEST_OUTCOME_CLASSES[number];

/** The terminal statuses a Responses turn can settle on. */
export type RequestTerminalStatus = Exclude<RequestOutcomeClass, "aborted">;

/**
 * The same three members as a runtime list, filtered out of the outcome roster rather than
 * typed out again, so the guard below cannot disagree with the type above it.
 */
export const REQUEST_TERMINAL_STATUSES: readonly RequestTerminalStatus[] = Object.freeze(
  REQUEST_OUTCOME_CLASSES.filter((value): value is RequestTerminalStatus => value !== "aborted"),
);

/** Why the response body stopped being read. Closed, and persisted as such. */
export const REQUEST_CLOSE_REASONS = Object.freeze([
  "terminal",
  "client_cancel",
  "non_stream",
  "body_stall",
  "body_overflow",
] as const);

export type RequestCloseReason = typeof REQUEST_CLOSE_REASONS[number];

/** Read-back guards for the two facts that reach a durable row as strings. */
export function isRequestTerminalStatus(value: unknown): value is RequestTerminalStatus {
  return typeof value === "string"
    && (REQUEST_TERMINAL_STATUSES as readonly string[]).includes(value);
}

export function isRequestCloseReason(value: unknown): value is RequestCloseReason {
  return typeof value === "string"
    && (REQUEST_CLOSE_REASONS as readonly string[]).includes(value);
}

/** The facts a terminal classification is allowed to read. */
export interface RequestOutcomeFacts {
  readonly status: number;
  readonly terminalStatus?: string | undefined;
  readonly closeReason?: "terminal" | "client_cancel" | "non_stream" | "body_stall" | "body_overflow" | undefined;
}

/** Classify one finished logical request. */
export function classifyRequestOutcome(facts: RequestOutcomeFacts): RequestOutcomeClass {
  if (facts.closeReason === "client_cancel" || facts.status === 499) return "aborted";
  if (facts.terminalStatus === "failed") return "failed";
  if (facts.terminalStatus === "incomplete"
    || facts.closeReason === "body_stall"
    || facts.closeReason === "body_overflow") return "incomplete";
  if (facts.terminalStatus === "completed") return "completed";
  if (facts.terminalStatus === undefined
    && (facts.status === 101 || (facts.status >= 200 && facts.status < 400))) return "completed";
  return "failed";
}

/** A count is reportable only when the writer recorded a non-negative integer. */
function reportableCount(value: number | undefined): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** Physical sends a finished request made, as the one number every surface shows. */
export function requestPhysicalSends(spend: RequestSpendTotals | undefined): number {
  return reportableCount(spend?.sends);
}

/** Sends whose attempt reached a terminal status, and sends that did not. */
export function requestSettledSends(spend: RequestSpendTotals | undefined): number {
  return reportableCount(spend?.settled);
}

export function requestUnresolvedSends(spend: RequestSpendTotals | undefined): number {
  return reportableCount(spend?.unresolved);
}
