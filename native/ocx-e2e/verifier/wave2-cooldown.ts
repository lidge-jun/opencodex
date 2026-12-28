import type { ScenarioTrace, TurnTrace } from "./types";

/**
 * R09 (X1 combo cooldown) on combo/cd = [p1/m-r09-a, p2/m-r09-b], four turns on one engine:
 *   t1 p1 fails before output (HTTP 503) and is cooled; p2 serves.
 *   t2 p1 is cooling and is skipped; p2 serves.
 *   t3 p2, now the only eligible target, fails before output inside its SSE stream and is cooled.
 *   t4 every target is cooling: 503 combo_unavailable with Retry-After, nothing sent upstream.
 */

const R09_COMBO_UNAVAILABLE_PREFIX =
  "No available targets for combo (2 targets; target 1 (p1): cooldown; target 2 (p2): cooldown)";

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
export function r09ComboUnavailableMessage(retryAfterSeconds: number): string {
  return R09_COMBO_UNAVAILABLE_PREFIX + " (retry in ~" + formatRetryIn(retryAfterSeconds) + ")";
}

const R09_COOLDOWN_SECONDS = 60;

/**
 * The refusal on turn[3] states the rest of the cooldown, which depends on how fast the run was. The header must
 * lie between the full cooldown and what remains after all turns. Returns null for one that the run cannot explain.
 */
export function r09RetryAfter(trace: ScenarioTrace): { header: string; message: string } | null {
  const header = trace.turns[3]?.headers["retry-after"];
  const seconds = Number(header);
  const elapsedMs = trace.turns.reduce((sum, turn) => sum + turn.elapsedMs, 0);
  const earliest = R09_COOLDOWN_SECONDS - Math.ceil(elapsedMs / 1_000) - 1;
  if (header === undefined || String(seconds) !== header || !Number.isInteger(seconds) || seconds < earliest || seconds > R09_COOLDOWN_SECONDS) return null;
  return { header, message: r09ComboUnavailableMessage(seconds) };
}

export interface PreOutputFailureClass {
  failedBeforeOutput: boolean;
  code: string | null;
}

/** Key-sorted copy, so a key-order difference between engines is not a mismatch. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((k) => [k, canonical(record[k])]));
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

export function validateR09Invariants(trace: ScenarioTrace): string[] {
  const errors: string[] = [];
  if (trace.turns.length !== 4) return ["R09: expected 4 turns, got " + trace.turns.length];
  const [t1, t2, t3, t4] = trace.turns as [TurnTrace, TurnTrace, TurnTrace, TurnTrace];
  for (const [i, t] of [t1, t2].entries()) {
    if (t.status !== 200 || t.sse?.terminalTuple?.responseStatus !== "completed" || t.sse.textConcat !== "r09-p2-ok") {
      errors.push("R09 turn[" + i + "]: expected p2 to complete with r09-p2-ok, got status=" + t.status + " text=" + JSON.stringify(t.sse?.textConcat));
    }
  }
  const failure = preOutputFailureClass(t3);
  if (!failure || !failure.failedBeforeOutput || failure.code !== "server_is_overloaded") {
    errors.push("R09 turn[2]: expected a pre-output server_is_overloaded failure, got " + JSON.stringify(failure) + " status=" + t3.status);
  }
  const err = t4.jsonBody?.error as Record<string, unknown> | undefined;
  const retryAfter = Number(t4.headers["retry-after"]);
  if (t4.status !== 503 || err?.code !== "combo_unavailable" || err.type !== "server_error") {
    errors.push("R09 turn[3]: expected 503 combo_unavailable, got status=" + t4.status + " " + t4.rawBodyText.slice(0, 200));
  } else {
    if (err.message !== r09ComboUnavailableMessage(retryAfter)) {
      errors.push("R09 turn[3]: message " + JSON.stringify(err.message) + " does not match Retry-After " + JSON.stringify(t4.headers["retry-after"]));
    }
    const want = { cause: "transient", targets: 2, attempted: 0, causes: { transient: 2 } };
    if (JSON.stringify(canonical(err.combo)) !== JSON.stringify(canonical(want))) {
      errors.push("R09 turn[3]: combo diagnostics " + JSON.stringify(err.combo));
    }
  }
  if (!Number.isInteger(retryAfter) || retryAfter < 55 || retryAfter > 60) {
    errors.push("R09 turn[3]: expected Retry-After 55..60 for the 60 s cooldown, got " + JSON.stringify(t4.headers["retry-after"]));
  }
  const order = trace.upstream.dispatches.map((d) => d.target).join(",");
  if (order !== "p1,p2,p2,p2") errors.push("R09: expected upstream dispatch order p1,p2,p2,p2 (p1 skipped while cooling, nothing on turn 4), got " + order);
  const attempts = trace.management.logs.map((l) => l.attemptCount).join(",");
  if (trace.management.logs.length !== 4 || attempts !== "2,1,1,0") {
    errors.push("R09: expected 4 /api/logs rows with attempts 2,1,1,0, got " + attempts);
  }
  const refusal = trace.management.logs[3];
  if (refusal && (refusal.status !== 503 || refusal.spendSends !== null)) {
    errors.push("R09 logs[3]: the all-cooling refusal must be a 503 row with no spend, got " + JSON.stringify(refusal));
  }
  const u = trace.management.usageTotals;
  if (!u || u.requests !== 4 || u.sends !== 4 || u.settledSends !== 4 || u.unresolvedSends !== 0) {
    errors.push("R09: /api/usage expected requests=4 sends=4 settled=4, got " + JSON.stringify(u));
  }
  return errors;
}

