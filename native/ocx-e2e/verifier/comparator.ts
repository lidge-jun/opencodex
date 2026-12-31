import { isBrokenUpload } from "./types";
import type { CompiledRules } from "../compare/allowlist";
import { describeDifference, judge, type JudgedDifference, type LedgerInput } from "../compare/judge";
import { bothSecrets, maskSecrets, withheld } from "../compare/secrets";
import { normalizeTrace, secretsOf } from "./trace-view";
import type {
  ComparisonResult,
  ScenarioId,
  ScenarioTrace,
  SseEvent,
  TerminalTuple,
  TurnTrace,
} from "./types";
import { isDeepStrictEqual } from "node:util";
import { scenario } from "../sim/cases";
import { preOutputFailureClass, retryMessage } from "./wave2-cooldown";
import { validateDashboard } from "./wave2-dashboard";



function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeMediaType(contentType: string | null): string | null {
  if (!contentType) return null;
  const semi = contentType.indexOf(";");
  return (semi >= 0 ? contentType.slice(0, semi) : contentType).trim().toLowerCase();
}

/** The parts of the forwarded input items that R03 checks. */
function summarizeDispatchInputOrder(body: unknown) {
  if (!isRecord(body) || !Array.isArray(body.input)) return null;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return body.input.map((item: unknown) => {
    const record = isRecord(item) ? item : {};
    return {
      kind: text(record.type) ?? (typeof record.role === "string" ? "message" : "unknown"),
      role: text(record.role),
      callId: text(record.call_id),
      name: text(record.name),
      arguments: text(record.arguments),
      output: record.output ?? null,
    };
  });
}

function extractEventIds(ev: SseEvent): {
  responseId: string | null;
  itemId: string | null;
  callId: string | null;
} {
  const json = ev.json;
  if (!json) return { responseId: null, itemId: null, callId: null };
  const response = isRecord(json.response) ? json.response : null;
  const item = isRecord(json.item) ? json.item : null;
  const responseId = response && typeof response.id === "string" ? response.id : null;
  const itemId =
    item && typeof item.id === "string"
      ? item.id
      : typeof json.item_id === "string"
        ? json.item_id
        : null;
  const callId =
    item && typeof item.call_id === "string"
      ? item.call_id
      : typeof json.call_id === "string"
        ? json.call_id
        : null;
  return { responseId, itemId, callId };
}

function collectResponseIds(sse: NonNullable<TurnTrace["sse"]>): string[] {
  const ids: string[] = [];
  for (const ev of sse.events) {
    const { responseId } = extractEventIds(ev);
    if (responseId !== null && !ids.includes(responseId)) {
      ids.push(responseId);
    }
  }
  return ids;
}

function assertTerminalFollowedByDone(
  errors: string[],
  label: string,
  sse: NonNullable<TurnTrace["sse"]>,
): void {
  const term = sse.terminalEvents[0];
  if (!term) return;
  const nextIdx = term.index + 1;
  const lastIdx = sse.events.length - 1;
  const doneEv = sse.events[nextIdx];
  if (nextIdx !== lastIdx || !doneEv || doneEv.data.trim() !== "[DONE]" || doneEv.json !== null) {
    errors.push(
      `${label}: expected final data: [DONE] sentinel immediately after terminal event at index ${term.index}, got tail=${JSON.stringify(sse.events.slice(nextIdx).map((e) => ({ effectiveType: e.effectiveType, data: e.data })))}`,
    );
  }
}

function checkUpstreamResetErrorConsistency(errors: string[], label: string, sse: NonNullable<TurnTrace["sse"]>): void {
  const term = sse.terminalEvents[0]?.event;
  const resp = term?.json && isRecord(term.json.response) ? term.json.response : null;
  const errObj = resp && isRecord(resp.error) ? resp.error : null;
  const lastErrObj = resp && isRecord(resp.last_error) ? resp.last_error : null;
  if (errObj && lastErrObj && errObj.message !== lastErrObj.message) {
    errors.push(
      `${label}: response.error.message !== response.last_error.message (${JSON.stringify(errObj.message)} vs ${JSON.stringify(lastErrObj.message)})`,
    );
  }
}

function tuplesEqual(a: TerminalTuple | null, b: TerminalTuple | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    a.type === b.type &&
    a.responseStatus === b.responseStatus &&
    a.errorCode === b.errorCode &&
    a.incompleteReason === b.incompleteReason
  );
}

function assertExactTuple(
  errors: string[],
  label: string,
  actual: TerminalTuple | null,
  expected: TerminalTuple,
): void {
  if (!tuplesEqual(actual, expected)) {
    errors.push(
      `${label}: terminal tuple mismatch: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
    );
  }
}

function headerContainsToken(value: string | undefined, sentinel: string): boolean {
  if (typeof value !== "string") return false;
  return value.split(",").some((part) => part.trim() === sentinel);
}

/**
 * Strict scenario invariants applied independently to EVERY trace BEFORE A-vs-B diffing.
 * Ensures two equally broken engines (e.g. both returning HTTP 500 or both omitting a terminal
 * or both leaking combo metadata) NEVER pass!
 */
export function validateScenarioInvariants(trace: ScenarioTrace): string[] {
  const errors: string[] = [];
  const sc: ScenarioId = trace.scenario;
  const spec = scenario(sc);

  // Global rule: HTTP 500 is NEVER a valid passing outcome on any M1 scenario.
  // Also enforce malformed-JSON, trailing-frame, and x-opencodex-request-id <-> /api/logs 1:1 matching.
  const turnReqIds: string[] = [];
  for (const turn of trace.turns) {
    if (turn.status === 500 || turn.status === 0) {
      errors.push(`${sc} turn[${turn.turnIndex}]: forbidden HTTP status ${turn.status}`);
    }
    if (turn.networkError !== null) {
      errors.push(`${sc} turn[${turn.turnIndex}]: unexpected client transport error: ${turn.networkError}`);
    }
    const headerReqId = turn.headers["x-opencodex-request-id"];
    if (typeof headerReqId !== "string" || headerReqId.trim().length === 0) {
      errors.push(`${sc} turn[${turn.turnIndex}]: missing response header x-opencodex-request-id`);
    } else {
      turnReqIds.push(headerReqId);
    }
    if (turn.sse) {
      const check = spec.checks.turns[turn.turnIndex];
      if (turn.sse.malformedJsonCount > (check?.maxMalformed ?? 0) || (turn.sse.hasMalformedJson && !check?.maxMalformed)) {
        errors.push(
          `${sc} turn[${turn.turnIndex}]: unexpected malformed JSON frames in SSE (count=${turn.sse.malformedJsonCount})`,
        );
      }
      if (!check?.abortMs && turn.sse.hasTrailingTruncatedFrame) {
        errors.push(`${sc} turn[${turn.turnIndex}]: unexpected trailing truncated SSE frame at EOF`);
      }
    }
  }
  if (turnReqIds.length === trace.turns.length && new Set(turnReqIds).size !== turnReqIds.length) {
    errors.push(`${sc}: duplicate x-opencodex-request-id across turns: ${JSON.stringify(turnReqIds)}`);
  }

  if (trace.management.activeTurnCount !== spec.value.expect.after.activeTurns) {
    errors.push(`${sc}: activeTurnCount must be 0 after completion, got ${trace.management.activeTurnCount}`);
  }
  if (trace.upstream.activeResponses !== 0) {
    errors.push(
      `${sc}: upstream.activeResponses must be 0 after completion (external leak check), got ${trace.upstream.activeResponses}`,
    );
  }
  const { remains } = trace;
  for (const problem of remains?.shutdownProblems ?? []) errors.push(sc + ": the engine did not shut down cleanly: " + problem);
  if (remains && remains.upstreamSockets !== null && remains.upstreamSockets !== spec.value.expect.after.openUpstreamSockets) {
    errors.push(sc + ": openUpstreamSockets must be 0 after shutdown, got " + remains.upstreamSockets);
  }
  for (const problem of trace.failedChecks ?? []) errors.push(sc + ": a live check failed: " + problem);
  const expectedLogs = spec.requests.length;
  if (trace.management.logs.length !== expectedLogs || trace.management.logsTotal !== expectedLogs) {
    errors.push(`${sc}: expected ${expectedLogs} new /api/logs row(s), got logs.length=${trace.management.logs.length} logsTotal=${trace.management.logsTotal}`);
  }
  if (turnReqIds.length === trace.turns.length && trace.management.logs.length === trace.turns.length) {
    const logReqIds: string[] = [];
    for (let i = 0; i < trace.management.logs.length; i++) {
      const row = trace.management.logs[i]!;
      const expectedReqId = turnReqIds[i]!;
      if (typeof row.requestId !== "string" || row.requestId.trim().length === 0) {
        errors.push(`${sc} logs[${i}]: missing /api/logs requestId`);
      } else {
        logReqIds.push(row.requestId);
        if (row.requestId !== expectedReqId) {
          errors.push(
            `${sc} logs[${i}]: /api/logs requestId=${JSON.stringify(row.requestId)} does not match turn[${i}] x-opencodex-request-id=${JSON.stringify(expectedReqId)}`,
          );
        }
      }
    }
    if (logReqIds.length === trace.management.logs.length && new Set(logReqIds).size !== logReqIds.length) {
      errors.push(`${sc}: duplicate /api/logs requestId values: ${JSON.stringify(logReqIds)}`);
    }
  }

  const expected = spec.value.expect.dispatches;
  const order = expected.map(d => d.upstream);
  const seen = trace.upstream.dispatches;
  const partial = Array.isArray(trace.upstream.otherRequests) ? trace.upstream.otherRequests.filter(isBrokenUpload).length : 0;
  if (trace.upstream.scenario !== sc || trace.upstream.receivedRequests !== expected.length + partial ||
    !isDeepStrictEqual(order, seen.map(d => d.target)) ||
    Object.entries(trace.upstream.dispatchesByTarget).some(([target, count]) => order.filter(name => name === target).length !== count)) {
    errors.push(sc + ": expected dispatches " + order.join(","));
  }
  for (const [i, dispatch] of seen.entries()) {
    if (dispatch.seq !== i + 1 || dispatch.method !== "POST" ||
      dispatch.statusSent === null) errors.push(sc + ": unexpected dispatch " + (i + 1));
    const earlier = seen.slice(0, i).filter(d => d.target === dispatch.target).length;
    let end = 0;
    const script = spec.value.upstreams[dispatch.target]?.script.find(entry => (end += entry.times) > earlier);
    if (dispatch.statusSent !== script?.reply.status) errors.push(sc + ": wrong reply status at dispatch " + (i + 1));
    if (script?.reply.end === "reset" && !dispatch.rstInjected) errors.push(sc + ": expected rstInjected");
  }
  if (trace.turns.length !== spec.requests.length) errors.push(sc + ": wrong number of turns");
  const subset = (actual: unknown, wanted: object) => isRecord(actual) && Object.entries(wanted).every(([k, v]) => isDeepStrictEqual(actual[k], v));
  for (const [index, request] of spec.requests.entries()) {
    const turn = trace.turns[index];
    if (!turn) continue;
    const label = sc + " turn[" + index + "]";
    const want = spec.value.expect.client[request.id]!;
    const check = spec.checks.turns[index]!;
    const { sse } = turn;
    const status = sse && check.alternateStreamStatus !== undefined ? check.alternateStreamStatus : want.status;
    if (turn.status !== status) errors.push(label + ": expected HTTP " + status);
    if (spec.value.expect.happensBefore.some(([a, b]) => a.startsWith(request.id + ".delta:") && b.startsWith("gate:")) && turn.firstDeltaBeforeRelease !== true) {
      errors.push(label + ": firstDeltaBeforeRelease must be true");
    }
    if (check.preOutputError) {
      const failure = preOutputFailureClass(turn);
      if (!failure?.failedBeforeOutput || failure.code !== check.preOutputError) errors.push(label + ": expected pre-output " + check.preOutputError);
    }
    const error = turn.jsonBody?.error;
    if (check.errorCode && (!isRecord(error) || error.code !== check.errorCode)) errors.push(label + ": expected error.code=" + check.errorCode);
    if (check.retry) {
      const { min, max, combo } = check.retry;
      const seconds = Number(turn.headers["retry-after"]);
      if (!Number.isInteger(seconds) || seconds < min || seconds > max) errors.push(label + ": unexpected Retry-After");
      if (!isRecord(error) || error.type !== check.retry.errorType || !isDeepStrictEqual(error.combo, combo)) errors.push(label + ": wrong combo diagnostics");
      if (!isRecord(error) || error.message !== retryMessage(seconds, check.retry)) errors.push(label + ": message does not match Retry-After");
    }
    if (check.forbidden) {
      const { headerTokens, eventTypes, dataSubstrings } = check.forbidden;
      for (const [name, token] of Object.entries(headerTokens)) {
        if (headerContainsToken(turn.headers[name.toLowerCase()], token)) errors.push(label + ": leaked rejected header " + name);
      }
      for (const event of sse?.events ?? []) {
        if (eventTypes.some(type => event.effectiveType === type || event.event === type)) errors.push(label + ": leaked rejected event");
        if (dataSubstrings.some(value => event.data.includes(value))) errors.push(label + ": leaked rejected event data");
      }
    }
    if (check.abortMs !== undefined) {
      if (!turn.abortedByClient || !seen[0]?.aborted) errors.push(label + ": missing client or upstream abort");
      if (turn.abortPropagationMs === null || turn.abortPropagationMs < 0 || turn.abortPropagationMs > check.abortMs) errors.push(label + ": invalid abortPropagationMs");
    }
    if (check.log && !subset(trace.management.logs[index], check.log)) errors.push(label + ": expected log " + JSON.stringify(check.log));
    if (want.terminalCount !== undefined && sse?.terminalCount !== want.terminalCount) errors.push(label + ": wrong terminalCount");
    if (want.terminal !== undefined && sse?.terminalTuple?.type !== want.terminal) errors.push(label + ": expected terminal " + want.terminal);
    if (want.text !== undefined && sse?.textConcat !== want.text) errors.push(label + ": expected textConcat=" + JSON.stringify(want.text));
    if (check.tuple) assertExactTuple(errors, label, sse?.terminalTuple ?? null, check.tuple);
    if (check.usage && !isDeepStrictEqual(sse?.usage, check.usage)) errors.push(label + ": unexpected SSE usage");
    if (check.tool && !subset(sse?.functionCalls[0], check.tool)) errors.push(label + ": wrong tool call or deltaArguments");
    if (check.forwardTool || check.forwardInput) {
      const sent = seen[index]?.body;
      const body = request.request.body;
      const wanted = body && "json" in body && isRecord(body.json) ? body.json : {};
      if (check.forwardTool && (!isRecord(sent) || sent.stream !== true || !Array.isArray(sent.tools) ||
        !Array.isArray(wanted.tools) || sent.tools[0]?.name !== (wanted.tools[0] as Record<string, unknown>).name)) errors.push(label + ": missing stream or tool");
      if (check.forwardInput && !isDeepStrictEqual(summarizeDispatchInputOrder(sent), summarizeDispatchInputOrder(wanted))) errors.push(label + ": forwarded input ordering or output mismatch");
    }
    if (!sse) continue;
    if (normalizeMediaType(turn.contentType) !== "text/event-stream") errors.push(label + ": expected text/event-stream");
    if (check.validUtf8 && sse.hadReplacementChar) errors.push(label + ": UTF-8 replacement character");
    const ids = collectResponseIds(sse);
    const id = check.responseId;
    if (id && !(id.endsWith("*") ? ids.some(actual => actual.startsWith(id.slice(0, -1))) : ids.includes(id))) errors.push(label + ": expected response id " + id);
    if (check.forbidId && ids.includes(check.forbidId)) errors.push(label + ": leaked " + check.forbidId);
    if (check.consistentErrors) checkUpstreamResetErrorConsistency(errors, label, sse);
    if (check.done) assertTerminalFollowedByDone(errors, label, sse);
  }
  if (spec.checks.totals && !subset(trace.management.usageTotals, spec.checks.totals)) errors.push(sc + ": /api/usage settlement mismatch");
  if (spec.checks.dashboard) errors.push(...validateDashboard(trace.dashboard, spec, trace.engine));
  return errors;
}

export interface TraceComparison extends ComparisonResult {
  /** The mismatches that are no differences. Neither the ledger nor the list of known differences can cover one. */
  problems: string[];
  /** Whether an output shows a secret. The comparison then reports only where. */
  hasLeak: boolean;
  differences: JudgedDifference[];
  /** Expired, unused and forbidden entries for this scenario. Each of them is a mismatch too. */
  ledgerProblems: string[];
}

/** The TypeScript engine downloads the price list in the background, so this file depends on the network and on the time. */
const BACKGROUND_FILES: ReadonlySet<string> = new Set(["ocx-home/price-catalog-cache.json"]);

/**
 * Two runs of one engine leave the same files behind. The two engines store their state in different files, so
 * between them this says nothing.
 */
function homeFileProblems(a: ScenarioTrace, b: ScenarioTrace): string[] {
  if (a.engine !== b.engine || (!a.remains && !b.remains)) return [];
  if (!a.remains || !b.remains) return ["only one side recorded what the engine left behind"];
  const [left, right] = [a, b].map(({ remains }) => new Set(remains!.homeFiles.filter((file) => !BACKGROUND_FILES.has(file)))) as [Set<string>, Set<string>];
  return [
    ...[...left].filter((file) => !right.has(file)).map((file) => "only A left the home file " + JSON.stringify(file)),
    ...[...right].filter((file) => !left.has(file)).map((file) => "only B left the home file " + JSON.stringify(file)),
  ];
}

/** Broken invariants and unusable recordings always fail. A ledger entry excuses only the exact difference it pins. */
export function compareTraces(traceA: ScenarioTrace, traceB: ScenarioTrace, ledger?: LedgerInput, rules?: CompiledRules): TraceComparison {
  const invariantErrorsA = validateScenarioInvariants(traceA);
  const invariantErrorsB = validateScenarioInvariants(traceB);
  const secrets = bothSecrets(secretsOf(traceA), secretsOf(traceB));
  const normalizedA = normalizeTrace(traceA, secrets, traceB, rules);
  const normalizedB = normalizeTrace(traceB, secrets, traceA, rules);
  if (normalizedA.leaks.length + normalizedB.leaks.length > 0) {
    const problems = withheld(normalizedA.leaks, normalizedB.leaks);
    return {
      ok: false, hasLeak: true, mismatches: problems, problems, differences: [], ledgerProblems: [],
      invariantErrorsA: [], invariantErrorsB: [], normalizedA: null, normalizedB: null,
    };
  }
  const { differences: found, ledgerProblems } = judge({
    caseId: traceA.scenario,
    a: { engine: traceA.engine, output: normalizedA.output },
    b: { engine: traceB.engine, output: normalizedB.output },
    ledger,
  });
  // Before they are described, because a description can show a part of a value.
  const differences = maskSecrets(found, secrets);
  const labels = traceA.engine === "rust" && traceB.engine === "ts" ? { ts: "B", rust: "A" } : { ts: "A", rust: "B" };

  const problems = [
    ...invariantErrorsA.map((error) => "[invariant:A] " + error),
    ...invariantErrorsB.map((error) => "[invariant:B] " + error),
    ...normalizedA.problems.map((problem) => "[recording:A] " + problem),
    ...normalizedB.problems.map((problem) => "[recording:B] " + problem),
    ...homeFileProblems(traceA, traceB).map((problem) => "[remains] " + problem),
    ...(traceA.scenario === traceB.scenario ? [] : ["scenario mismatch: A=" + traceA.scenario + " !== B=" + traceB.scenario]),
    ...ledgerProblems.map((problem) => "[ledger] " + problem),
  ];
  const mismatches = [
    ...problems,
    ...differences.filter((difference) => difference.excusedBy === null)
      .map((difference) => traceA.scenario + " " + describeDifference(difference, labels)),
  ];

  return maskSecrets({
    ok: mismatches.length === 0,
    hasLeak: false,
    mismatches,
    problems,
    invariantErrorsA,
    invariantErrorsB,
    normalizedA: normalizedA.output,
    normalizedB: normalizedB.output,
    differences,
    ledgerProblems,
  }, secrets);
}
