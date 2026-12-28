import type {
  ComparisonResult,
  ScenarioId,
  ScenarioTrace,
  SseEvent,
  TerminalTuple,
  TurnTrace,
  UpstreamDispatchRecord,
} from "./types";
import { preOutputFailureClass, validateR09Invariants, withR09RetryAdviceNormalized } from "./wave2-cooldown";
import { normalizeDashboardProbe, validateR10Invariants } from "./wave2-dashboard";

export const MAX_R04_ABORT_PROPAGATION_MS = 2_000;

const VOLATILE_RESPONSE_HEADERS = new Set([
  "date",
  "x-opencodex-request-id",
  "x-opencodex-served-by",
  "x-request-id",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

const VOLATILE_UPSTREAM_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "user-agent",
  "connection",
  "accept-encoding",
  "x-request-id",
  "transfer-encoding",
  "keep-alive",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalize ONLY explicitly documented nondeterminism:
 * - loopback ephemeral ports (`127.0.0.1:<port>`)
 * - temp paths (`/tmp/...`, `/var/folders/...`)
 * - ISO timestamps
 */
export function normalizeVolatileText(text: string): string {
  return text
    .replace(/\b(?:127\.0\.0\.1|localhost):\d+/g, (m) =>
      m.startsWith("localhost:") ? "localhost:<port>" : "127.0.0.1:<port>",
    )
    .replace(/\[::1\]:\d+/g, "[::1]:<port>")
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s"'`]+/g, "<tmp-path>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<iso-ts>");
}

export function normalizeMediaType(contentType: string | null): string | null {
  if (!contentType) return null;
  const semi = contentType.indexOf(";");
  return (semi >= 0 ? contentType.slice(0, semi) : contentType).trim().toLowerCase();
}

export function normalizeResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(headers).sort()) {
    const lower = key.toLowerCase();
    if (VOLATILE_RESPONSE_HEADERS.has(lower)) continue;
    const raw = headers[key]!;
    out[lower] = lower === "content-type" ? (normalizeMediaType(raw) ?? raw) : normalizeVolatileText(raw);
  }
  return out;
}

function normalizeUpstreamRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
  reqIdSlots?: Map<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(headers).sort()) {
    const lower = key.toLowerCase();
    if (VOLATILE_UPSTREAM_REQUEST_HEADERS.has(lower)) continue;
    const rawVal = headers[key];
    if (rawVal === undefined) continue;
    const joined = Array.isArray(rawVal) ? rawVal.join(", ") : rawVal;
    const normalized = normalizeVolatileText(joined);
    out[lower] = reqIdSlots?.get(normalized) ?? normalized;
  }
  return out;
}

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidTimestampValue(value: unknown): boolean {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0;
  }
  if (typeof value === "string") {
    return ISO_TS_RE.test(value) && !Number.isNaN(Date.parse(value));
  }
  return false;
}

function normalizeJsonValue(value: unknown, reqIdSlots?: Map<string, string>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (reqIdSlots?.has(value)) return reqIdSlots.get(value)!;
    return normalizeVolatileText(value);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item) => normalizeJsonValue(item, reqIdSlots));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (
        (key === "created_at" || key === "completed_at" || key === "timestamp" || key === "generatedAt") &&
        isValidTimestampValue(value[key])
      ) {
        out[key] = "<ts>";
      } else if ((key === "requestId" || key === "request_id") && typeof value[key] === "string") {
        out[key] = reqIdSlots?.get(value[key] as string) ?? "<request-id>";
      } else {
        out[key] = normalizeJsonValue(value[key], reqIdSlots);
      }
    }
    return out;
  }
  return value;
}

function summarizeDispatchInputOrder(body: unknown): Array<{
  kind: string;
  role: string | null;
  callId: string | null;
  name: string | null;
  arguments: string | null;
  output: unknown;
}> | null {
  if (!isRecord(body) || !Array.isArray(body.input)) return null;
  return body.input.map((item) => {
    if (!isRecord(item)) {
      return { kind: typeof item, role: null, callId: null, name: null, arguments: null, output: null };
    }
    const type = typeof item.type === "string" ? item.type : typeof item.role === "string" ? "message" : "unknown";
    const role = typeof item.role === "string" ? item.role : null;
    const callId = typeof item.call_id === "string" ? item.call_id : null;
    const name = typeof item.name === "string" ? item.name : null;
    const args = typeof item.arguments === "string" ? item.arguments : null;
    const output = "output" in item && item.output !== undefined ? normalizeJsonValue(item.output) : null;
    return { kind: type, role, callId, name, arguments: args, output };
  });
}

function normalizeDispatch(d: UpstreamDispatchRecord, reqIdSlots?: Map<string, string>) {
  const model = isRecord(d.body) && typeof d.body.model === "string" ? d.body.model : null;
  return {
    seq: d.seq,
    target: d.target,
    method: d.method,
    path: d.path,
    model,
    headers: normalizeUpstreamRequestHeaders(d.headers, reqIdSlots),
    body: normalizeJsonValue(d.body, reqIdSlots),
    aborted: d.aborted,
    completed: d.completed,
    statusSent: d.statusSent,
    rstInjected: d.rstInjected === true,
    inputOrder: summarizeDispatchInputOrder(d.body),
  };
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

const UPSTREAM_RESET_MESSAGE_PREFIX = "Upstream stream terminated unexpectedly: ";
const MAX_UPSTREAM_RESET_DETAIL_LEN = 256;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const FORBIDDEN_RESET_DETAIL_RE = /(?:\bbearer\s|sk-|\bpanic\b|\btodo\b|\bfixme\b|token=)/i;
const RUNTIME_IO_DETAIL_TOKEN_RE =
  /(?:econnreset|socket|connection|closed|reset|eof|unexpected|stream|hyper|broken pipe|abort|timeout|body|incomplete|\bio\b)/i;

function isAllowedUpstreamResetDetail(detail: string): boolean {
  if (detail.trim().length === 0) return false;
  if (detail.length > MAX_UPSTREAM_RESET_DETAIL_LEN) return false;
  if (CONTROL_CHAR_RE.test(detail)) return false;
  if (FORBIDDEN_RESET_DETAIL_RE.test(detail)) return false;
  return RUNTIME_IO_DETAIL_TOKEN_RE.test(detail);
}

function normalizeUpstreamResetErrorObject(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if (value.code !== "upstream_reset" || typeof value.message !== "string") return value;
  if (!value.message.startsWith(UPSTREAM_RESET_MESSAGE_PREFIX)) return value;
  const detail = value.message.slice(UPSTREAM_RESET_MESSAGE_PREFIX.length);
  if (!isAllowedUpstreamResetDetail(detail)) return value;
  return {
    ...value,
    message: `${UPSTREAM_RESET_MESSAGE_PREFIX}<runtime-io-error>`,
  };
}

function normalizeSseEventJson(ev: SseEvent, reqIdSlots?: Map<string, string>): unknown {
  if (!ev.json) return null;
  const normalized = normalizeJsonValue(ev.json, reqIdSlots);
  if (ev.effectiveType !== "response.failed" || !isRecord(normalized) || !isRecord(normalized.response)) {
    return normalized;
  }
  const resp = normalized.response;
  const rawResp = isRecord(ev.json.response) ? ev.json.response : null;
  const rawErr = rawResp && isRecord(rawResp.error) ? rawResp.error : null;
  const rawLastErr = rawResp && isRecord(rawResp.last_error) ? rawResp.last_error : null;
  if (rawErr && rawLastErr && rawErr.message !== rawLastErr.message) {
    return normalized;
  }
  const nextError = "error" in resp ? normalizeUpstreamResetErrorObject(resp.error) : undefined;
  const nextLastError = "last_error" in resp ? normalizeUpstreamResetErrorObject(resp.last_error) : undefined;
  if (nextError === resp.error && nextLastError === resp.last_error) {
    return normalized;
  }
  return {
    ...normalized,
    response: {
      ...resp,
      ...("error" in resp ? { error: nextError } : {}),
      ...("last_error" in resp ? { last_error: nextLastError } : {}),
    },
  };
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

function normalizeTurn(turn: TurnTrace, reqIdSlots?: Map<string, string>) {
  return {
    turnIndex: turn.turnIndex,
    model: turn.model,
    status: turn.status,
    mediaType: normalizeMediaType(turn.contentType),
    headers: normalizeResponseHeaders(turn.headers),
    firstDeltaBeforeRelease: turn.firstDeltaBeforeRelease,
    abortedByClient: turn.abortedByClient,
    networkError: turn.networkError ? normalizeVolatileText(turn.networkError) : null,
    sse: turn.sse
      ? {
          eventTypes: turn.sse.eventTypes,
          eventFrames: turn.sse.events.map((ev) => ({
            event: ev.event,
            explicitEvent: ev.explicitEvent,
            effectiveType: ev.effectiveType,
            sseId: ev.id,
            sseRetry: ev.retry,
            ...extractEventIds(ev),
            json: normalizeSseEventJson(ev, reqIdSlots),
            hasJsonError: ev.jsonError !== null,
          })),
          terminalCount: turn.sse.terminalCount,
          terminalTuple: turn.sse.terminalTuple,
          terminalTuplesAll: turn.sse.terminalEvents.map((t) => t.tuple),
          textDeltas: turn.sse.textDeltas,
          textConcat: turn.sse.textConcat,
          functionCalls: turn.sse.functionCalls,
          usage: turn.sse.usage,
          hadReplacementChar: turn.sse.hadReplacementChar,
          hasMalformedJson: turn.sse.hasMalformedJson,
          malformedJsonCount: turn.sse.malformedJsonCount,
          hasTrailingTruncatedFrame: turn.sse.hasTrailingTruncatedFrame,
        }
      : null,
    jsonBody: turn.jsonBody ? normalizeJsonValue(turn.jsonBody, reqIdSlots) : null,
    nonSseRawBody: !turn.sse && turn.jsonBody === null ? normalizeVolatileText(turn.rawBodyText) : null,
  };
}

export function normalizeTraceForDiff(trace: ScenarioTrace) {
  const turnReqIdToSlot = new Map<string, string>();
  for (const turn of trace.turns) {
    const reqId = turn.headers["x-opencodex-request-id"];
    if (typeof reqId === "string" && reqId.trim().length > 0 && !turnReqIdToSlot.has(reqId)) {
      turnReqIdToSlot.set(reqId, `<turn-${turn.turnIndex}-request-id>`);
    }
  }
  // R09 turn[2] is compared by failure class; see R09_DECLARED_PROJECTION in wave2-cooldown.ts.
  const projectedTurn = (index: number) => trace.scenario === "R09" && index === 2;
  const normalizedLogs = trace.management.logs.map((row, index) => ({
    ...row,
    ...(projectedTurn(index) ? { closeReason: "<projected: final-target failure presentation>" } : {}),
    requestId:
      row.requestId === null
        ? null
        : (turnReqIdToSlot.get(row.requestId) ?? "<unmatched-request-id>"),
  }));

  return {
    scenario: trace.scenario,
    turns: trace.turns.map((turn, index) =>
      projectedTurn(index)
        ? { turnIndex: turn.turnIndex, model: turn.model, preOutputFailure: preOutputFailureClass(turn) }
        : normalizeTurn(trace.scenario === "R09" && index === 3 ? withR09RetryAdviceNormalized(turn) : turn, turnReqIdToSlot),
    ),
    upstream: {
      scenario: trace.upstream.scenario,
      activeResponses: trace.upstream.activeResponses,
      dispatchesByTarget: {
        p1: trace.upstream.dispatchesByTarget.p1,
        p2: trace.upstream.dispatchesByTarget.p2,
      },
      dispatches: trace.upstream.dispatches.map((d) => normalizeDispatch(d, turnReqIdToSlot)),
    },
    management: {
      activeTurnCount: trace.management.activeTurnCount,
      isDraining: trace.management.isDraining,
      logsTotal: trace.management.logsTotal,
      logs: normalizedLogs,
      usageTotals: ["R08", "R09", "R10"].includes(trace.scenario) ? trace.management.usageTotals : null,
    },
    dashboard: trace.scenario === "R10" ? normalizeDashboardProbe(trace.dashboard) : null,
  };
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

function checkNoRejectedComboMetadata(errors: string[], turn: TurnTrace, label: string): void {
  const rlRemaining = turn.headers["x-ratelimit-remaining-requests"];
  if (headerContainsToken(rlRemaining, "0")) {
    errors.push(`${label}: leaked rejected p1 header x-ratelimit-remaining-requests: ${JSON.stringify(rlRemaining)}`);
  }
  const primaryUsed = turn.headers["x-codex-primary-used-percent"];
  if (headerContainsToken(primaryUsed, "99")) {
    errors.push(`${label}: leaked rejected p1 header x-codex-primary-used-percent: ${JSON.stringify(primaryUsed)}`);
  }
  if (turn.sse) {
    for (const ev of turn.sse.events) {
      if (ev.effectiveType === "codex.rate_limits" || ev.event === "codex.rate_limits") {
        errors.push(`${label}: leaked rejected combo event codex.rate_limits`);
      }
      if (ev.effectiveType === "codex.response.metadata" || ev.event === "codex.response.metadata") {
        errors.push(`${label}: leaked rejected combo event codex.response.metadata`);
      }
      if (ev.data.includes("server_is_overloaded")) {
        errors.push(`${label}: leaked rejected combo error code server_is_overloaded`);
      }
    }
  }
}

/**
 * Strict scenario invariants applied independently to EVERY trace BEFORE A-vs-B diffing.
 * Ensures two equally broken engines (e.g. both returning HTTP 500 or both omitting a terminal
 * or both leaking combo metadata) NEVER pass!
 */
export function validateScenarioInvariants(trace: ScenarioTrace): string[] {
  const errors: string[] = [];
  const sc: ScenarioId = trace.scenario;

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
      if (sc !== "R07B" && (turn.sse.hasMalformedJson || turn.sse.malformedJsonCount > 0)) {
        errors.push(
          `${sc} turn[${turn.turnIndex}]: unexpected malformed JSON frames in SSE (count=${turn.sse.malformedJsonCount})`,
        );
      }
      if (sc !== "R04" && turn.sse.hasTrailingTruncatedFrame) {
        errors.push(`${sc} turn[${turn.turnIndex}]: unexpected trailing truncated SSE frame at EOF`);
      }
    }
  }
  if (turnReqIds.length === trace.turns.length && new Set(turnReqIds).size !== turnReqIds.length) {
    errors.push(`${sc}: duplicate x-opencodex-request-id across turns: ${JSON.stringify(turnReqIds)}`);
  }

  if (trace.management.activeTurnCount !== 0) {
    errors.push(`${sc}: activeTurnCount must be 0 after completion, got ${trace.management.activeTurnCount}`);
  }
  if (trace.upstream.activeResponses !== 0) {
    errors.push(
      `${sc}: upstream.activeResponses must be 0 after completion (external leak check), got ${trace.upstream.activeResponses}`,
    );
  }
  if (sc !== "R04" && sc !== "R08") {
    const expectedLogs = sc === "R09" ? 4 : sc === "R03" ? 2 : 1;
    if (trace.management.logs.length !== expectedLogs || trace.management.logsTotal !== expectedLogs) {
      errors.push(
        `${sc}: expected ${expectedLogs} new /api/logs row(s), got logs.length=${trace.management.logs.length} logsTotal=${trace.management.logsTotal}`,
      );
    }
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

  if (sc === "R01") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R01: missing turn 0");
      return errors;
    }
    if (t.status !== 200) errors.push(`R01: expected HTTP 200, got ${t.status}`);
    if (normalizeMediaType(t.contentType) !== "text/event-stream") {
      errors.push(`R01: expected text/event-stream, got ${t.contentType}`);
    }
    if (t.firstDeltaBeforeRelease !== true) {
      errors.push(`R01: firstDeltaBeforeRelease must be true (buffered-only engine rejected)`);
    }
    if (!t.sse) {
      errors.push("R01: missing parsed SSE");
    } else {
      if (t.sse.terminalCount !== 1) errors.push(`R01: expected terminalCount===1, got ${t.sse.terminalCount}`);
      assertExactTuple(errors, "R01", t.sse.terminalTuple, {
        type: "response.completed",
        responseStatus: "completed",
        errorCode: null,
        incompleteReason: null,
      });
      if (t.sse.textConcat !== "first second") {
        errors.push(`R01: expected textConcat="first second", got ${JSON.stringify(t.sse.textConcat)}`);
      }
      if (!collectResponseIds(t.sse).includes("resp_r01")) {
        errors.push(`R01: expected upstream response id "resp_r01", got ${JSON.stringify(collectResponseIds(t.sse))}`);
      }
      if (
        !t.sse.usage ||
        t.sse.usage.input_tokens !== 10 ||
        t.sse.usage.output_tokens !== 5 ||
        t.sse.usage.total_tokens !== 15
      ) {
        errors.push(`R01: unexpected usage ${JSON.stringify(t.sse.usage)}`);
      }
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R01: expected dispatches {p1:1,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
  } else if (sc === "R02") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R02: missing turn 0");
      return errors;
    }
    if (t.status !== 200) errors.push(`R02: expected HTTP 200, got ${t.status}`);
    if (!t.sse) {
      errors.push("R02: missing parsed SSE");
    } else {
      if (t.sse.terminalCount !== 1) errors.push(`R02: expected terminalCount===1, got ${t.sse.terminalCount}`);
      assertExactTuple(errors, "R02", t.sse.terminalTuple, {
        type: "response.completed",
        responseStatus: "completed",
        errorCode: null,
        incompleteReason: null,
      });
      if (t.sse.hadReplacementChar) {
        errors.push("R02: UTF-8 replacement character U+FFFD detected in decoded SSE");
      }
      if (t.sse.textConcat !== "한글테스트𐐀🚀") {
        errors.push(`R02: expected textConcat="한글테스트𐐀🚀", got ${JSON.stringify(t.sse.textConcat)}`);
      }
      const fn = t.sse.functionCalls[0];
      if (!fn || fn.arguments !== '{"text":"한글𐐀"}' || fn.deltaArguments !== '{"text":"한글𐐀"}') {
        errors.push(
          `R02: expected tool args & deltaArguments '{"text":"한글𐐀"}', got ${JSON.stringify(fn)}`,
        );
      }
      if (!collectResponseIds(t.sse).includes("resp_r02")) {
        errors.push(`R02: expected upstream response id "resp_r02", got ${JSON.stringify(collectResponseIds(t.sse))}`);
      }
      if (
        !t.sse.usage ||
        t.sse.usage.input_tokens !== 12 ||
        t.sse.usage.output_tokens !== 8 ||
        t.sse.usage.total_tokens !== 20
      ) {
        errors.push(`R02: unexpected usage ${JSON.stringify(t.sse.usage)}`);
      }
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R02: expected dispatches {p1:1,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
  } else if (sc === "R03") {
    const t1 = trace.turns[0];
    const t2 = trace.turns[1];
    if (!t1 || !t2) {
      errors.push(`R03: expected 2 turns, got ${trace.turns.length}`);
      return errors;
    }
    for (const [idx, t] of [t1, t2].entries()) {
      if (t.status !== 200) errors.push(`R03 turn[${idx}]: expected HTTP 200, got ${t.status}`);
      if (!t.sse || t.sse.terminalCount !== 1) {
        errors.push(`R03 turn[${idx}]: expected terminalCount===1, got ${t.sse?.terminalCount}`);
      } else {
        assertExactTuple(errors, `R03 turn[${idx}]`, t.sse.terminalTuple, {
          type: "response.completed",
          responseStatus: "completed",
          errorCode: null,
          incompleteReason: null,
        });
      }
    }
    const fn = t1.sse?.functionCalls[0];
    if (
      !fn ||
      fn.callId !== "call_r03_1" ||
      fn.name !== "probe" ||
      fn.arguments !== '{"q":"ok"}' ||
      fn.deltaArguments !== '{"q":"ok"}'
    ) {
      errors.push(`R03 turn[0]: unexpected tool call ${JSON.stringify(fn)}`);
    }
    if (t2.sse?.textConcat !== "tool-resumed-ok") {
      errors.push(`R03 turn[1]: expected textConcat="tool-resumed-ok", got ${JSON.stringify(t2.sse?.textConcat)}`);
    }
    if (
      !t2.sse?.usage ||
      t2.sse.usage.input_tokens !== 25 ||
      t2.sse.usage.output_tokens !== 6 ||
      t2.sse.usage.total_tokens !== 31
    ) {
      errors.push(`R03 turn[1]: unexpected usage ${JSON.stringify(t2.sse?.usage)}`);
    }
    if (t1.sse && !collectResponseIds(t1.sse).includes("resp_r03_1")) {
      errors.push(`R03 turn[0]: expected upstream response id "resp_r03_1", got ${JSON.stringify(collectResponseIds(t1.sse))}`);
    }
    if (t2.sse && !collectResponseIds(t2.sse).includes("resp_r03_2")) {
      errors.push(`R03 turn[1]: expected upstream response id "resp_r03_2", got ${JSON.stringify(collectResponseIds(t2.sse))}`);
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 2 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R03: expected dispatches {p1:2,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    const d1 = trace.upstream.dispatches[0];
    if (
      !d1 ||
      !isRecord(d1.body) ||
      d1.body.stream !== true ||
      !Array.isArray(d1.body.tools) ||
      d1.body.tools.length < 1 ||
      !isRecord(d1.body.tools[0]) ||
      d1.body.tools[0].name !== "probe"
    ) {
      errors.push(`R03: turn 1 upstream request missing stream=true or tools[0].name="probe": ${JSON.stringify(d1?.body)}`);
    }
    const d2 = trace.upstream.dispatches[1];
    const inputOrder = d2 ? summarizeDispatchInputOrder(d2.body) : null;
    if (
      !inputOrder ||
      inputOrder.length !== 3 ||
      inputOrder[0]!.role !== "user" ||
      inputOrder[1]!.kind !== "function_call" ||
      inputOrder[1]!.callId !== "call_r03_1" ||
      inputOrder[1]!.name !== "probe" ||
      inputOrder[1]!.arguments !== '{"q":"ok"}' ||
      inputOrder[2]!.kind !== "function_call_output" ||
      inputOrder[2]!.callId !== "call_r03_1" ||
      inputOrder[2]!.output !== '{"status":"probe-ok"}'
    ) {
      errors.push(
        `R03: turn 2 upstream input ordering / call_id / arguments / output mismatch: ${JSON.stringify(inputOrder)}`,
      );
    }
  } else if (sc === "R04") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R04: missing turn 0");
      return errors;
    }
    if (!t.abortedByClient) {
      errors.push("R04: client did not perform abort after first delta");
    }
    if (!t.sse || !t.sse.textConcat.includes("abort-me")) {
      errors.push(`R04: expected first delta "abort-me" before cancel, got ${JSON.stringify(t.sse?.textConcat)}`);
    }
    if (t.sse && !collectResponseIds(t.sse).includes("resp_r04")) {
      errors.push(`R04: expected upstream response id "resp_r04", got ${JSON.stringify(collectResponseIds(t.sse))}`);
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R04: expected dispatches {p1:1,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    if (!trace.upstream.dispatches[0]?.aborted) {
      errors.push("R04: upstream did not observe aborted===true");
    }
    if (t.abortPropagationMs === null) {
      errors.push("R04: missing abortPropagationMs measurement");
    } else if (t.abortPropagationMs > MAX_R04_ABORT_PROPAGATION_MS) {
      errors.push(
        `R04: abortPropagationMs=${t.abortPropagationMs}ms exceeded max ${MAX_R04_ABORT_PROPAGATION_MS}ms`,
      );
    }
    if (trace.management.logs.length !== 1 || trace.management.logsTotal !== 1) {
      errors.push(
        `R04: expected 1 /api/logs row, got logs.length=${trace.management.logs.length} logsTotal=${trace.management.logsTotal}`,
      );
    }
    const cancelLog = trace.management.logs.find(
      (row) => row.status === 499 && row.closeReason === "client_cancel",
    );
    if (!cancelLog) {
      errors.push(`R04: /api/logs missing {status:499, closeReason:"client_cancel"}, got ${JSON.stringify(trace.management.logs)}`);
    } else if (cancelLog.spendSends !== 1) {
      errors.push(`R04: /api/logs expected spend.sends===1, got ${JSON.stringify(cancelLog)}`);
    }
  } else if (sc === "R05") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R05: missing turn 0");
      return errors;
    }
    if (t.status !== 200) errors.push(`R05: expected HTTP 200, got ${t.status}`);
    checkNoRejectedComboMetadata(errors, t, "R05");
    if (!t.sse) {
      errors.push("R05: missing parsed SSE");
    } else {
      if (t.sse.terminalCount !== 1) errors.push(`R05: expected terminalCount===1, got ${t.sse.terminalCount}`);
      assertExactTuple(errors, "R05", t.sse.terminalTuple, {
        type: "response.completed",
        responseStatus: "completed",
        errorCode: null,
        incompleteReason: null,
      });
      if (t.sse.textConcat !== "from-p2") {
        errors.push(`R05: expected textConcat="from-p2", got ${JSON.stringify(t.sse.textConcat)}`);
      }
      const r05Ids = collectResponseIds(t.sse);
      if (!r05Ids.includes("resp_p2") || r05Ids.includes("resp_p1")) {
        errors.push(`R05: expected upstream response id "resp_p2" without "resp_p1", got ${JSON.stringify(r05Ids)}`);
      }
      if (
        !t.sse.usage ||
        t.sse.usage.input_tokens !== 20 ||
        t.sse.usage.output_tokens !== 10 ||
        t.sse.usage.total_tokens !== 30
      ) {
        errors.push(`R05: unexpected usage ${JSON.stringify(t.sse.usage)}`);
      }
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 1) {
      errors.push(`R05: expected dispatches {p1:1,p2:1}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    const r05Log = trace.management.logs[0];
    if (
      !r05Log ||
      r05Log.provider !== "combo" ||
      r05Log.status !== 200 ||
      r05Log.attemptCount !== 2 ||
      r05Log.spendSends !== 2
    ) {
      errors.push(
        `R05: /api/logs expected {provider:"combo", status:200, attemptCount:2, spendSends:2}, got ${JSON.stringify(r05Log)}`,
      );
    }
  } else if (sc === "R06") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R06: missing turn 0");
      return errors;
    }
    if (t.status !== 200) errors.push(`R06: expected HTTP 200 SSE after first output, got ${t.status}`);
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R06: post-output overload must NOT failover to p2; expected {p1:1,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    if (!t.sse) {
      errors.push("R06: missing parsed SSE");
    } else {
      if (t.sse.textConcat !== "partial") {
        errors.push(`R06: expected textConcat="partial", got ${JSON.stringify(t.sse.textConcat)}`);
      }
      if (!collectResponseIds(t.sse).includes("resp_r06")) {
        errors.push(`R06: expected upstream response id "resp_r06", got ${JSON.stringify(collectResponseIds(t.sse))}`);
      }
      if (t.sse.terminalCount !== 1) errors.push(`R06: expected terminalCount===1, got ${t.sse.terminalCount}`);
      assertExactTuple(errors, "R06", t.sse.terminalTuple, {
        type: "response.failed",
        responseStatus: "failed",
        errorCode: "server_is_overloaded",
        incompleteReason: null,
      });
    }
    const r06Log = trace.management.logs[0];
    if (!r06Log || r06Log.terminalSource !== "synthetic" || r06Log.spendSends !== 1) {
      errors.push(`R06: /api/logs expected {terminalSource:"synthetic", spendSends:1}, got ${JSON.stringify(r06Log)}`);
    }
  } else if (sc === "R07A") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R07A: missing turn 0");
      return errors;
    }
    if (t.status !== 200) errors.push(`R07A: expected HTTP 200, got ${t.status}`);
    if (normalizeMediaType(t.contentType) !== "text/event-stream") {
      errors.push(`R07A: expected text/event-stream, got ${t.contentType}`);
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R07A: expected dispatches {p1:1,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    if (t.firstDeltaBeforeRelease !== true) {
      errors.push("R07A: firstDeltaBeforeRelease must be true (the close is gated on the client receiving before-reset)");
    }
    if (!t.sse) {
      errors.push("R07A: missing parsed SSE");
    } else {
      if (!collectResponseIds(t.sse).includes("resp_r07a")) {
        errors.push(`R07A: expected upstream response id "resp_r07a", got ${JSON.stringify(collectResponseIds(t.sse))}`);
      }
      if (t.sse.textConcat !== "before-reset") {
        errors.push(`R07A: expected textConcat="before-reset", got ${JSON.stringify(t.sse.textConcat)}`);
      }
      if (t.sse.terminalCount !== 1) errors.push(`R07A: expected terminalCount===1, got ${t.sse.terminalCount}`);
      assertExactTuple(errors, "R07A", t.sse.terminalTuple, {
        type: "response.failed",
        responseStatus: "failed",
        errorCode: "upstream_reset",
        incompleteReason: null,
      });
      checkUpstreamResetErrorConsistency(errors, "R07A", t.sse);
      assertTerminalFollowedByDone(errors, "R07A", t.sse);
    }
    const r07aLog = trace.management.logs[0];
    if (!r07aLog || r07aLog.terminalSource !== "synthetic" || r07aLog.spendSends !== 1) {
      errors.push(
        `R07A: /api/logs expected {terminalSource:"synthetic", spendSends:1}, got ${JSON.stringify(r07aLog)}`,
      );
    }
  } else if (sc === "R07B") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R07B: missing turn 0");
      return errors;
    }
    if (t.status !== 200) errors.push(`R07B: expected HTTP 200, got ${t.status}`);
    if (normalizeMediaType(t.contentType) !== "text/event-stream") {
      errors.push(`R07B: expected text/event-stream, got ${t.contentType}`);
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R07B: expected dispatches {p1:1,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    if (!t.sse) {
      errors.push("R07B: missing parsed SSE");
    } else {
      if (!collectResponseIds(t.sse).includes("resp_r07b")) {
        errors.push(`R07B: expected upstream response id "resp_r07b", got ${JSON.stringify(collectResponseIds(t.sse))}`);
      }
      if (t.sse.malformedJsonCount > 1) {
        errors.push(`R07B: expected at most 1 malformed JSON frame (flushed truncated tail), got ${t.sse.malformedJsonCount}`);
      }
      if (t.sse.textConcat !== "before-eof") {
        errors.push(`R07B: expected textConcat="before-eof", got ${JSON.stringify(t.sse.textConcat)}`);
      }
      if (t.sse.terminalCount !== 1) errors.push(`R07B: expected terminalCount===1, got ${t.sse.terminalCount}`);
      assertExactTuple(errors, "R07B", t.sse.terminalTuple, {
        type: "response.incomplete",
        responseStatus: "incomplete",
        errorCode: null,
        incompleteReason: "adapter_eof",
      });
      assertTerminalFollowedByDone(errors, "R07B", t.sse);
    }
    const r07bLog = trace.management.logs[0];
    if (!r07bLog || r07bLog.terminalSource !== "synthetic" || r07bLog.spendSends !== 1) {
      errors.push(
        `R07B: /api/logs expected {terminalSource:"synthetic", spendSends:1}, got ${JSON.stringify(r07bLog)}`,
      );
    }
  } else if (sc === "R07C") {
    const t = trace.turns[0];
    if (!t) {
      errors.push("R07C: missing turn 0");
      return errors;
    }
    if (t.status !== 200) errors.push(`R07C: expected HTTP 200, got ${t.status}`);
    if (normalizeMediaType(t.contentType) !== "text/event-stream") {
      errors.push(`R07C: expected text/event-stream, got ${t.contentType}`);
    }
    if (trace.upstream.dispatchesByTarget.p1 !== 1 || trace.upstream.dispatchesByTarget.p2 !== 0) {
      errors.push(`R07C: expected dispatches {p1:1,p2:0}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    if (t.firstDeltaBeforeRelease !== true) {
      errors.push("R07C: firstDeltaBeforeRelease must be true (the RST is gated on the client receiving before-rst)");
    }
    if (trace.upstream.dispatches[0]?.rstInjected !== true) {
      errors.push(
        `R07C: expected upstream dispatches[0].rstInjected===true (true TCP RST via resetAndDestroy), got ${JSON.stringify(trace.upstream.dispatches[0]?.rstInjected)}`,
      );
    }
    if (!t.sse) {
      errors.push("R07C: missing parsed SSE");
    } else {
      if (!collectResponseIds(t.sse).includes("resp_r07c")) {
        errors.push(`R07C: expected upstream response id "resp_r07c", got ${JSON.stringify(collectResponseIds(t.sse))}`);
      }
      if (t.sse.textConcat !== "before-rst") {
        errors.push(`R07C: expected textConcat="before-rst", got ${JSON.stringify(t.sse.textConcat)}`);
      }
      if (t.sse.terminalCount !== 1) errors.push(`R07C: expected terminalCount===1, got ${t.sse.terminalCount}`);
      assertExactTuple(errors, "R07C", t.sse.terminalTuple, {
        type: "response.failed",
        responseStatus: "failed",
        errorCode: "upstream_reset",
        incompleteReason: null,
      });
      checkUpstreamResetErrorConsistency(errors, "R07C", t.sse);
      assertTerminalFollowedByDone(errors, "R07C", t.sse);
    }
    const r07cLog = trace.management.logs[0];
    if (!r07cLog || r07cLog.terminalSource !== "synthetic" || r07cLog.spendSends !== 1) {
      errors.push(
        `R07C: /api/logs expected {terminalSource:"synthetic", spendSends:1}, got ${JSON.stringify(r07cLog)}`,
      );
    }
  } else if (sc === "R08") {
    const [t1, t2, t3] = trace.turns;
    if (!t1 || !t2 || !t3) {
      errors.push(`R08: expected 3 turns, got ${trace.turns.length}`);
      return errors;
    }
    if (t1.status !== 200 || !t1.sse || t1.sse.terminalCount !== 1) {
      errors.push(`R08 turn[0]: expected HTTP 200 + 1 terminal, got status=${t1.status} terminals=${t1.sse?.terminalCount}`);
    } else {
      assertExactTuple(errors, "R08 turn[0]", t1.sse.terminalTuple, {
        type: "response.completed",
        responseStatus: "completed",
        errorCode: null,
        incompleteReason: null,
      });
      if (!collectResponseIds(t1.sse).some((id) => id.startsWith("resp_r08_p1"))) {
        errors.push(`R08 turn[0]: expected upstream response id "resp_r08_p1*", got ${JSON.stringify(collectResponseIds(t1.sse))}`);
      }
      if (t1.sse.textConcat !== "r08-p1-ok") {
        errors.push(`R08 turn[0]: expected textConcat="r08-p1-ok", got ${JSON.stringify(t1.sse.textConcat)}`);
      }
      if (
        !t1.sse.usage ||
        t1.sse.usage.input_tokens !== 100 ||
        t1.sse.usage.output_tokens !== 40 ||
        t1.sse.usage.total_tokens !== 140
      ) {
        errors.push(`R08 turn[0]: unexpected SSE usage ${JSON.stringify(t1.sse.usage)}`);
      }
    }
    if (t2.status !== 400) {
      errors.push(`R08 turn[1]: expected HTTP 400, got ${t2.status}`);
    }
    const t2Err = isRecord(t2.jsonBody?.error) ? t2.jsonBody.error : null;
    if (!t2Err || t2Err.code !== "invalid_request") {
      errors.push(`R08 turn[1]: expected error.code="invalid_request", got ${JSON.stringify(t2.jsonBody)}`);
    }
    if (t3.status !== 200 || !t3.sse || t3.sse.terminalCount !== 1) {
      errors.push(`R08 turn[2]: expected HTTP 200 + 1 terminal, got status=${t3.status} terminals=${t3.sse?.terminalCount}`);
    } else {
      assertExactTuple(errors, "R08 turn[2]", t3.sse.terminalTuple, {
        type: "response.completed",
        responseStatus: "completed",
        errorCode: null,
        incompleteReason: null,
      });
      if (!collectResponseIds(t3.sse).some((id) => id.startsWith("resp_r08_p2"))) {
        errors.push(`R08 turn[2]: expected upstream response id "resp_r08_p2*", got ${JSON.stringify(collectResponseIds(t3.sse))}`);
      }
      if (t3.sse.textConcat !== "r08-p2-ok") {
        errors.push(`R08 turn[2]: expected textConcat="r08-p2-ok", got ${JSON.stringify(t3.sse.textConcat)}`);
      }
      if (
        !t3.sse.usage ||
        t3.sse.usage.input_tokens !== 200 ||
        t3.sse.usage.output_tokens !== 50 ||
        t3.sse.usage.total_tokens !== 250
      ) {
        errors.push(`R08 turn[2]: unexpected SSE usage ${JSON.stringify(t3.sse.usage)}`);
      }
    }
    checkNoRejectedComboMetadata(errors, t3, "R08 turn[2]");
    if (trace.upstream.dispatchesByTarget.p1 !== 3 || trace.upstream.dispatchesByTarget.p2 !== 1) {
      errors.push(`R08: expected dispatches {p1:3,p2:1}, got ${JSON.stringify(trace.upstream.dispatchesByTarget)}`);
    }
    if (trace.management.logs.length !== 3 || trace.management.logsTotal !== 3) {
      errors.push(
        `R08: expected 3 /api/logs entries, got logs.length=${trace.management.logs.length} logsTotal=${trace.management.logsTotal}`,
      );
    } else {
      const [l0, l1, l2] = trace.management.logs;
      if (l0!.spendSends !== 1 || l1!.spendSends !== 1 || l2!.spendSends !== 2 || l2!.provider !== "combo" || l2!.attemptCount !== 2) {
        errors.push(
          `R08: /api/logs spend/combo mismatch: ${JSON.stringify(trace.management.logs.map((l) => ({ provider: l.provider, attemptCount: l.attemptCount, spendSends: l.spendSends })))}`,
        );
      }
      if (l0!.inputTokens !== 100 || l0!.outputTokens !== 40 || l0!.totalTokens !== 140) {
        errors.push(`R08 logs[0]: expected usage 100/40/140, got ${JSON.stringify(l0)}`);
      }
      if (l2!.inputTokens !== 200 || l2!.outputTokens !== 50 || l2!.totalTokens !== 250) {
        errors.push(`R08 logs[2]: expected usage 200/50/250, got ${JSON.stringify(l2)}`);
      }
    }
    const u = trace.management.usageTotals;
    if (
      !u ||
      u.requests !== 3 ||
      u.sends !== 4 ||
      u.settledSends !== 4 ||
      u.unresolvedSends !== 0 ||
      u.inputTokens !== 300 ||
      u.outputTokens !== 90 ||
      u.totalTokens !== 390
    ) {
      errors.push(
        `R08: /api/usage settlement mismatch: actual=${JSON.stringify(u)} expected={requests:3,sends:4,settledSends:4,unresolvedSends:0,inputTokens:300,outputTokens:90,totalTokens:390}`,
      );
    }
  }
  if (sc === "R09") errors.push(...validateR09Invariants(trace));
  if (sc === "R10") errors.push(...validateR10Invariants(trace.dashboard));

  return errors;
}

function deepDiff(path: string, a: unknown, b: unknown, out: string[]): void {
  if (Object.is(a, b)) return;
  if (typeof a !== typeof b || a === null || b === null) {
    out.push(`${path}: A=${JSON.stringify(a)} !== B=${JSON.stringify(b)}`);
    return;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      out.push(`${path}: array mismatch A=${JSON.stringify(a)} !== B=${JSON.stringify(b)}`);
      return;
    }
    if (a.length !== b.length) {
      out.push(`${path}.length: A=${a.length} !== B=${b.length} (A=${JSON.stringify(a)} B=${JSON.stringify(b)})`);
      return;
    }
    for (let i = 0; i < a.length; i++) {
      deepDiff(`${path}[${i}]`, a[i], b[i], out);
    }
    return;
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of [...keys].sort()) {
      deepDiff(`${path}.${key}`, a[key], b[key], out);
    }
    return;
  }
  out.push(`${path}: A=${JSON.stringify(a)} !== B=${JSON.stringify(b)}`);
}

export function compareTraces(traceA: ScenarioTrace, traceB: ScenarioTrace): ComparisonResult {
  const invariantErrorsA = validateScenarioInvariants(traceA);
  const invariantErrorsB = validateScenarioInvariants(traceB);
  const normalizedA = normalizeTraceForDiff(traceA);
  const normalizedB = normalizeTraceForDiff(traceB);

  const mismatches: string[] = [];
  for (const err of invariantErrorsA) mismatches.push(`[invariant:A] ${err}`);
  for (const err of invariantErrorsB) mismatches.push(`[invariant:B] ${err}`);

  if (traceA.scenario !== traceB.scenario) {
    mismatches.push(`scenario mismatch: A=${traceA.scenario} !== B=${traceB.scenario}`);
  } else {
    deepDiff(traceA.scenario, normalizedA, normalizedB, mismatches);
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    invariantErrorsA,
    invariantErrorsB,
    normalizedA,
    normalizedB,
  };
}
