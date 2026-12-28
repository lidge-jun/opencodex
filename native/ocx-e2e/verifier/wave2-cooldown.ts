import type { ScenarioTrace, TurnTrace } from "./types";
import { scenario, type TurnChecks } from "../sim/cases";

type Retry = NonNullable<TurnChecks["retry"]>;

/** `formatClientRetryIn` (src/lib/client-retry-after.ts) for whole seconds. */
export function formatRetryIn(seconds: number): string {
  const s = Math.max(1, seconds);
  if (s < 60) return s + "s";
  const minutes = Math.ceil(s / 60);
  if (minutes < 60) return minutes + "m";
  const hours = Math.ceil(minutes / 60);
  return hours < 24 ? hours + "h" : Math.ceil(hours / 24) + "d";
}

/**
 * The refusal message for a given Retry-After: both engines build the advice from the header
 * they send, so ~58s and ~1m are equally valid depending on how long the first turns took.
 */
export function retryMessage(retryAfterSeconds: number, spec: Retry): string {
  return spec.prefix + " (retry in ~" + formatRetryIn(retryAfterSeconds) + ")";
}

/**
 * The refusal states the rest of the cooldown, which depends on how fast the run was. The header must
 * lie between the full cooldown and what remains after all turns. Returns null for one that the run cannot explain.
 */
export function retryAfterFacts(trace: ScenarioTrace): { header: string; message: string } | null {
  const checks = scenario(trace.scenario).checks.turns;
  const index = checks.findIndex(turn => turn.retry);
  const spec = checks[index]?.retry;
  if (!spec) return null;
  const header = trace.turns[index]?.headers["retry-after"];
  const seconds = Number(header);
  const elapsedMs = trace.turns.reduce((sum, turn) => sum + turn.elapsedMs, 0);
  const earliest = spec.max - Math.ceil(elapsedMs / 1_000) - 1;
  if (header === undefined || String(seconds) !== header || !Number.isInteger(seconds) || seconds < earliest || seconds > spec.max) return null;
  return { header, message: retryMessage(seconds, spec) };
}

export interface PreOutputFailureClass {
  failedBeforeOutput: boolean;
  code: string | null;
}

/** The failure class of a turn that failed before any output, whichever presentation carried it. */
export function preOutputFailureClass(turn: TurnTrace): PreOutputFailureClass | null {
  if (turn.sse) {
    const tuple = turn.sse.terminalTuple;
    // Exactly one terminal, and it is the failure: a later response.completed would otherwise
    // hide behind the first tuple the parser keeps.
    if (turn.status !== 200 || turn.sse.terminalCount !== 1 || !tuple
      || tuple.type !== "response.failed" || tuple.responseStatus !== "failed") return null;
    return { failedBeforeOutput: turn.sse.textConcat === "" && turn.sse.functionCalls.length === 0, code: tuple.errorCode };
  }
  const error = turn.jsonBody?.error;
  if (turn.status < 400 || !error || typeof error !== "object" || Array.isArray(error)) return null;
  const code = (error as Record<string, unknown>).code;
  return { failedBeforeOutput: true, code: typeof code === "string" ? code : null };
}

