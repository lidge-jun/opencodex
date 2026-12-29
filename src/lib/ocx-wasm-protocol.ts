import {
  DEFAULT_MAX_BUFFERED_CHUNKS, DEFAULT_MAX_SSE_EVENT_BYTES, DEFAULT_MAX_SSE_FRAME_BYTES,
  decOk, decodeOptStr, decodeOptU64, errFrom, invalidJson, isNonNegInt, isPlainObject, isSafeU64,
  okEnvelope, requireObj, utf8Encoder,
  type AbiError, type AbiResponse, type DecodeResult, type ProtocolCommitDecision,
  type ProtocolCommitReason, type ProtocolDecodeSseRequest, type ProtocolDecodeSseResponse,
  type ProtocolEvaluateTurnRequest, type ProtocolEvaluateTurnResponse, type ProtocolSealReason,
  type ProtocolSseRecord, type ProtocolTerminalKind, type ProtocolTurnEventInput,
} from "./ocx-wasm-contract";

const REPLAY_REFUSAL_CODES = new Set(["upstream_response_refused", "upstream_reset_replay_refused"]);
const PRE_OUTPUT_CONTROL_EVENTS = new Set(["response.created", "response.in_progress", "response.queued", "response.heartbeat"]);
const CODEX_METADATA_CONTROL_EVENTS = new Set(["codex.rate_limits", "codex.response.metadata"]);
const NON_REPLAYABLE_FAILED_CODES = new Set(["required_tool_not_called"]);
const NON_REPLAYABLE_UPSTREAM_CODES = new Set([
  "upstream_no_response", "upstream_closed_before_response", "upstream_reset_replay_refused", "upstream_response_refused",
]);
const RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS = new Set([
  "adapter_eof", "missing_terminal_event", "upstream_stall_timeout", "max_output_tokens",
]);
const OUTPUT_OR_TOOL_PREFIXES = [
  "response.output_", "response.content_part.", "response.function_call", "response.custom_tool_call",
  "response.mcp_call", "response.web_search_call", "response.file_search_call",
  "response.code_interpreter_call", "response.image_generation_call", "response.computer_call",
  "response.reasoning", "response.refusal", "response.audio",
];
const MAX_REPLAY_ENVELOPE_DEPTH = 12;

const PRE_OUTPUT_EVENT_FIELDS = new Set([
  "type", "response", "sequence_number", "replayUnsafe", "error", "last_error",
  "incomplete_details", "status", "output", "item", "delta", "content", "message", "code",
]);
const PRE_OUTPUT_SNAPSHOT_FIELDS = new Set([
  "id", "object", "created_at", "completed_at", "status", "model", "output", "error", "last_error",
  "incomplete_details", "usage", "background", "instructions", "max_output_tokens", "max_tool_calls",
  "metadata", "parallel_tool_calls", "previous_response_id", "prompt", "prompt_cache_key",
  "prompt_cache_retention", "reasoning", "safety_identifier", "service_tier", "store", "temperature",
  "text", "tool_choice", "tools", "top_p", "top_logprobs", "truncation", "user", "end_turn", "replayUnsafe",
]);
const PRE_OUTPUT_STR_FIELDS = [
  "id", "object", "model", "prompt_cache_key", "prompt_cache_retention",
  "safety_identifier", "service_tier", "truncation", "user", "instructions",
];
const PRE_OUTPUT_NUM_FIELDS = ["created_at", "max_output_tokens", "max_tool_calls", "temperature", "top_p", "top_logprobs"];
const SNAPSHOT_FORBIDDEN_FIELDS = ["error", "last_error", "incomplete_details", "completed_at", "previous_response_id"];
const EVENT_FORBIDDEN_FIELDS = ["error", "last_error", "incomplete_details", "item", "delta", "content", "message", "code"];
const SNAPSHOT_FALSE_FIELDS = ["end_turn", "background", "store"];

const FUNC_TOOL_KEYS = new Set(["type", "name", "description", "parameters", "strict"]);
const CUSTOM_TOOL_KEYS = new Set(["type", "name", "description", "format"]);
const CUSTOM_FORMAT_KEYS = new Set(["type", "syntax", "definition"]);
const TOOL_SEARCH_KEYS = new Set(["type", "execution", "description"]);
const NAMESPACE_TOOL_KEYS = new Set(["type", "name", "description", "tools"]);
const PROMPT_KEYS = new Set(["id", "version", "variables"]);
const TOOL_CHOICE_KEYS = new Set(["type", "name", "namespace", "function"]);
const TOOL_CHOICE_FN_KEYS = new Set(["name"]);
const USAGE_KEYS = new Set(["input_tokens", "output_tokens", "total_tokens", "input_tokens_details", "output_tokens_details"]);
const TEXT_KEYS = new Set(["format", "verbosity"]);
const TEXT_FORMAT_KEYS = new Set(["type", "name", "description", "schema", "strict"]);
const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const REASONING_SUMMARIES = new Set(["auto", "concise", "detailed"]);
const SSE_REQ_KEYS = new Set(["chunks", "includeComments", "maxEventBytes"]);
const TURN_REQ_KEYS = new Set(["shouldRetryHeader", "events", "sealNonReplayable", "maxBufferedBytes", "maxBufferedChunks"]);
const TURN_EVENT_KEYS = new Set(["event", "data", "rawBytes"]);

const isAbsent = (v: unknown): boolean => v === undefined || v === null;
const hasOnlyKeys = (obj: unknown, allowed: ReadonlySet<string>): obj is Record<string, unknown> =>
  isPlainObject(obj) && Object.keys(obj).every(k => allowed.has(k));
const optStr = (obj: Record<string, unknown>, k: string): boolean => isAbsent(obj[k]) || typeof obj[k] === "string";
const optBool = (v: unknown): boolean => isAbsent(v) || typeof v === "boolean";
const optObj = (v: unknown): boolean => isAbsent(v) || isPlainObject(v);
const optFiniteNum = (v: unknown): boolean => isAbsent(v) || (typeof v === "number" && Number.isFinite(v));
const optNonNegNum = (v: unknown): boolean => isAbsent(v) || (typeof v === "number" && Number.isFinite(v) && v >= 0);
const isStringRecord = (v: unknown): boolean => isPlainObject(v) && Object.values(v).every(item => typeof item === "string");
const outputFieldIsEmpty = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.length === 0);
const nonblank = (s: unknown): string | undefined => (typeof s === "string" && s.trim().length > 0 ? s.trim() : undefined);
const commitOutput = (eventType: string): ProtocolCommitDecision => ({ kind: "committed", reason: { code: "output_event", eventType } });
const commitCode = (code: "opaque_or_unknown" | "replay_unsafe"): ProtocolCommitDecision => ({ kind: "committed", reason: { code } });

function safeSnapshotTool(tool: Record<string, unknown>, rem: { n: number }, depth: number): boolean {
  const t = tool.type;
  if (t === "tool_search") return hasOnlyKeys(tool, TOOL_SEARCH_KEYS) && tool.execution === "client" && optStr(tool, "description");
  if (typeof tool.name !== "string" || !optStr(tool, "description")) return false;
  if (t === "function") return hasOnlyKeys(tool, FUNC_TOOL_KEYS) && optObj(tool.parameters) && optBool(tool.strict);
  if (t === "namespace") return hasOnlyKeys(tool, NAMESPACE_TOOL_KEYS) && safeSnapshotTools(tool.tools, rem, depth + 1);
  if (t !== "custom" || !hasOnlyKeys(tool, CUSTOM_TOOL_KEYS)) return false;
  if (isAbsent(tool.format)) return true;
  return hasOnlyKeys(tool.format, CUSTOM_FORMAT_KEYS)
    && (tool.format.type === "text" || tool.format.type === "grammar")
    && optStr(tool.format, "syntax") && optStr(tool.format, "definition");
}

function safeSnapshotTools(value: unknown, rem: { n: number }, depth: number): boolean {
  if (depth > 4 || !Array.isArray(value)) return false;
  for (const tool of value) {
    if (rem.n === 0 || !isPlainObject(tool)) return false;
    rem.n -= 1;
    if (!safeSnapshotTool(tool, rem, depth)) return false;
  }
  return true;
}

function safeSnapshotToolChoice(choice: unknown): boolean {
  if (isAbsent(choice)) return true;
  if (typeof choice === "string") return choice === "none" || choice === "auto" || choice === "required";
  if (
    !hasOnlyKeys(choice, TOOL_CHOICE_KEYS)
    || (choice.type !== "function" && choice.type !== "custom" && choice.type !== "tool_search")
    || !optStr(choice, "name") || !optStr(choice, "namespace")
  ) return false;
  return isAbsent(choice.function) || (hasOnlyKeys(choice.function, TOOL_CHOICE_FN_KEYS) && typeof choice.function.name === "string");
}

function safeSnapshotUsage(usage: unknown): boolean {
  if (isAbsent(usage)) return true;
  if (!hasOnlyKeys(usage, USAGE_KEYS)) return false;
  if (!["input_tokens", "output_tokens", "total_tokens"].every(k => optNonNegNum(usage[k]))) return false;
  return ([["input_tokens_details", "cached_tokens"], ["output_tokens_details", "reasoning_tokens"]] as const).every(([k, sub]) => {
    const d = usage[k];
    return isAbsent(d) || (isPlainObject(d) && Object.entries(d).every(([fk, fv]) => fk === sub && typeof fv === "number" && Number.isFinite(fv) && fv >= 0));
  });
}

function safeSnapshotReasoningAndText(s: Record<string, unknown>): boolean {
  if (!isAbsent(s.reasoning)) {
    if (!isPlainObject(s.reasoning)) return false;
    for (const [k, v] of Object.entries(s.reasoning)) {
      if (k !== "effort" && k !== "summary" && k !== "generate_summary") return false;
      if (v !== null && (typeof v !== "string" || (k === "effort" ? !REASONING_EFFORTS.has(v) : !REASONING_SUMMARIES.has(v)))) return false;
    }
  }
  if (isAbsent(s.text)) return true;
  if (!hasOnlyKeys(s.text, TEXT_KEYS) || !optStr(s.text, "verbosity")) return false;
  const f = s.text.format;
  if (isAbsent(f)) return true;
  return hasOnlyKeys(f, TEXT_FORMAT_KEYS)
    && (f.type === "text" || f.type === "json_object" || f.type === "json_schema")
    && optStr(f, "name") && optStr(f, "description") && optObj(f.schema) && optBool(f.strict);
}

function preOutputSnapshotIsSafe(s: unknown): boolean {
  if (!hasOnlyKeys(s, PRE_OUTPUT_SNAPSHOT_FIELDS) || !outputFieldIsEmpty(s.output)) return false;
  if (!isAbsent(s.status) && s.status !== "queued" && s.status !== "in_progress") return false;
  if (SNAPSHOT_FORBIDDEN_FIELDS.some(f => !isAbsent(s[f]))) return false;
  if (SNAPSHOT_FALSE_FIELDS.some(f => !isAbsent(s[f]) && s[f] !== false)) return false;
  if (!isAbsent(s.object) && s.object !== "response") return false;
  if (PRE_OUTPUT_STR_FIELDS.some(k => !optStr(s, k)) || PRE_OUTPUT_NUM_FIELDS.some(k => !optFiniteNum(s[k]))) return false;
  if (!optBool(s.parallel_tool_calls)) return false;
  if (!isAbsent(s.tools) && !safeSnapshotTools(s.tools, { n: 4096 }, 0)) return false;
  if (!isAbsent(s.prompt)) {
    if (!hasOnlyKeys(s.prompt, PROMPT_KEYS) || typeof s.prompt.id !== "string" || !optStr(s.prompt, "version")) return false;
    if (!isAbsent(s.prompt.variables) && !isStringRecord(s.prompt.variables)) return false;
  }
  if (!safeSnapshotToolChoice(s.tool_choice)) return false;
  if (!isAbsent(s.metadata) && !isStringRecord(s.metadata)) return false;
  return safeSnapshotUsage(s.usage) && safeSnapshotReasoningAndText(s);
}

function preOutputControlIsSafe(payload: Record<string, unknown>): boolean {
  if (!hasOnlyKeys(payload, PRE_OUTPUT_EVENT_FIELDS)) return false;
  if (payload.sequence_number !== undefined && !isSafeU64(payload.sequence_number)) return false;
  if (EVENT_FORBIDDEN_FIELDS.some(f => !isAbsent(payload[f]))) return false;
  if (!isAbsent(payload.status) && payload.status !== "queued" && payload.status !== "in_progress") return false;
  return outputFieldIsEmpty(payload.output) && (isAbsent(payload.response) || preOutputSnapshotIsSafe(payload.response));
}

function visitReplayCarrier(value: unknown, depth: number, inDetails: boolean, includeExplicitVeto: boolean): boolean {
  if (depth > MAX_REPLAY_ENVELOPE_DEPTH) return false;
  if (inDetails && Array.isArray(value)) return value.some(item => visitReplayCarrier(item, depth + 1, true, includeExplicitVeto));
  if (!isPlainObject(value)) return false;
  if (includeExplicitVeto && value.retryable === false) return true;
  if (typeof value.code === "string" && REPLAY_REFUSAL_CODES.has(value.code)) return true;
  if ("cause" in value && visitReplayCarrier(value.cause, depth + 1, false, includeExplicitVeto)) return true;
  return "details" in value && visitReplayCarrier(value.details, depth + 1, true, includeExplicitVeto);
}

function isBodyReplayVetoObject(root: Record<string, unknown>, includeExplicitVeto: boolean): boolean {
  const response = isPlainObject(root.response) ? root.response : undefined;
  const errObj = isPlainObject(root.error) ? root.error : undefined;
  const roots: Array<[unknown, number]> = [
    [root, 0], [root.error, 1], [root.last_error, 1],
    ...(includeExplicitVeto ? [[errObj?.last_error, 1] as [unknown, number]] : []),
    [root.incomplete_details, 1], [response, 1], [response?.error, 2],
    [response?.last_error, 2], [response?.incomplete_details, 2],
  ];
  return roots.some(([carrier, depth]) => visitReplayCarrier(carrier, depth, false, includeExplicitVeto));
}

export function inspectBodyReplayVetoFallback(payload: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { return false; }
  return isPlainObject(parsed) && isBodyReplayVetoObject(parsed, true);
}

function isCyberPolicyMessage(text: string): boolean {
  const lower = text.toLowerCase();
  return /"code"\s*:\s*"cyber_policy"/.test(lower)
    || /\bcode\s*[:=]\s*["']?cyber_policy\b/.test(lower)
    || lower.includes("high-risk cybersecurity")
    || lower.includes("high-risk cyber activity")
    || lower.includes("high-risk cyber ")
    || lower.includes("possible cybersecurity risk")
    || (lower.includes("flagged") && (lower.includes("cybersecurity") || lower.includes("cyber activity")));
}

function errorCarriers(payload: Record<string, unknown>): unknown[] {
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  return [resp?.error, payload.error, resp?.last_error, payload.last_error];
}

function hasCarrierCode(payload: Record<string, unknown>, codes: ReadonlySet<string>, includeRoot = false): boolean {
  if (includeRoot && typeof payload.code === "string" && codes.has(payload.code)) return true;
  return errorCarriers(payload).some(c => isPlainObject(c) && typeof c.code === "string" && codes.has(c.code));
}

function hasCyberPolicyTerminalError(payload: Record<string, unknown>): boolean {
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  for (const cand of [payload.error, payload.last_error, resp?.error, resp?.incomplete_details, payload, resp]) {
    if (!isPlainObject(cand)) continue;
    const msg = nonblank(cand.message);
    if (nonblank(cand.code) === "cyber_policy" || (msg && isCyberPolicyMessage(msg))) return true;
  }
  return false;
}

function completionHasEmbeddedError(payload: Record<string, unknown>): boolean {
  return isBodyReplayVetoObject(payload, false) || errorCarriers(payload).some(cand =>
    (typeof cand === "string" && Boolean(nonblank(cand)))
    || (isPlainObject(cand) && Boolean(nonblank(cand.type) || nonblank(cand.code) || nonblank(cand.message))),
  );
}

function incompleteCarriersVetoReplay(payload: Record<string, unknown>): boolean {
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  if (payload.end_turn === false || resp?.end_turn === false) return true;
  return [payload.incomplete_details, resp?.incomplete_details].some(details =>
    isPlainObject(details) && "reason" in details
    && (typeof details.reason !== "string" || !RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS.has(details.reason)),
  );
}

function classifyEventPayload(eventType: string, payload: Record<string, unknown>): ProtocolCommitDecision {
  if (PRE_OUTPUT_CONTROL_EVENTS.has(eventType)) return preOutputControlIsSafe(payload) ? { kind: "hold" } : commitCode("opaque_or_unknown");
  if (CODEX_METADATA_CONTROL_EVENTS.has(eventType)) return { kind: "hold" };
  if (eventType === "keepalive" && Object.keys(payload).length === 1 && "type" in payload) return { kind: "hold" };
  if (eventType === "response.output_text.delta") {
    return payload.delta === undefined || payload.delta === "" ? { kind: "hold" } : commitOutput(eventType);
  }
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  const hasOutput = !outputFieldIsEmpty(payload.output) || (resp !== undefined && !outputFieldIsEmpty(resp.output));
  if (eventType === "response.completed") {
    return hasOutput ? commitOutput(eventType) : { kind: "accepted_terminal", terminal: completionHasEmbeddedError(payload) ? "failed" : "completed" };
  }
  if (eventType === "response.incomplete") {
    if (hasOutput) return commitOutput(eventType);
    if (hasCyberPolicyTerminalError(payload)) return { kind: "accepted_terminal", terminal: "failed" };
    return incompleteCarriersVetoReplay(payload) || hasCarrierCode(payload, NON_REPLAYABLE_UPSTREAM_CODES, true) || isBodyReplayVetoObject(payload, true)
      ? { kind: "accepted_terminal", terminal: "incomplete" } : { kind: "hold" };
  }
  if (eventType === "response.failed") {
    if (hasOutput) return commitOutput(eventType);
    return hasCarrierCode(payload, NON_REPLAYABLE_FAILED_CODES) || hasCarrierCode(payload, NON_REPLAYABLE_UPSTREAM_CODES, true) || isBodyReplayVetoObject(payload, true)
      ? { kind: "accepted_terminal", terminal: "failed" } : { kind: "hold" };
  }
  return OUTPUT_OR_TOOL_PREFIXES.some(prefix => eventType.startsWith(prefix)) ? commitOutput(eventType) : commitCode("opaque_or_unknown");
}

interface SseDecoderState {
  records: ProtocolSseRecord[];
  strippedBom: boolean;
  eventName?: string;
  dataLines: string[];
  eventBytes: number;
  includeComments: boolean;
  maxEventBytes: number;
}

function flushSseEvent(state: SseDecoderState): void {
  if (state.dataLines.length > 0) {
    state.records.push({ kind: "event", ...(state.eventName !== undefined ? { event: state.eventName } : {}), data: state.dataLines.join("\n") });
  }
  state.eventName = undefined;
  state.dataLines = [];
  state.eventBytes = 0;
}

function processSseLine(state: SseDecoderState, rawLine: string): AbiError | undefined {
  let current = rawLine;
  if (!state.strippedBom) {
    state.strippedBom = true;
    if (current.startsWith("\uFEFF")) current = current.slice(1);
  }
  if (current.length === 0) { flushSseEvent(state); return undefined; }
  if (current.startsWith(":")) {
    if (state.includeComments) {
      const rest = current.slice(1);
      state.records.push({ kind: "comment", comment: rest.startsWith(" ") ? rest.slice(1) : rest });
    }
    return undefined;
  }
  const colon = current.indexOf(":");
  const field = colon >= 0 ? current.slice(0, colon) : current;
  const rawValue = colon >= 0 ? current.slice(colon + 1) : "";
  const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
  if (field === "event") state.eventName = value.length > 0 ? value : undefined;
  else if (field === "data") {
    state.eventBytes += utf8Encoder.encode(value).length + (state.dataLines.length > 0 ? 1 : 0);
    if (state.eventBytes > state.maxEventBytes) {
      return { code: "sse_decode_error", message: `SSE event exceeded max_event_bytes (${state.eventBytes} > ${state.maxEventBytes})` };
    }
    state.dataLines.push(value);
  }
  return undefined;
}

export function decodeSseChunksFallback(request: ProtocolDecodeSseRequest): AbiResponse<ProtocolDecodeSseResponse> {
  const checked = requireObj(request, SSE_REQ_KEYS, "request must be an object");
  if (!checked.ok) return errFrom(checked.error);
  const obj = checked.value;
  if (!Array.isArray(obj.chunks) || !obj.chunks.every(c => typeof c === "string")) {
    return errFrom({ code: "invalid_json", message: "chunks must be an array of strings" });
  }
  if (obj.includeComments !== undefined && typeof obj.includeComments !== "boolean") {
    return errFrom({ code: "invalid_json", message: "includeComments must be a boolean" });
  }
  const maxEventBytes = isAbsent(obj.maxEventBytes) ? DEFAULT_MAX_SSE_EVENT_BYTES : obj.maxEventBytes;
  if (!isNonNegInt(maxEventBytes)) return errFrom({ code: "invalid_json", message: "maxEventBytes must be a non-negative integer" });
  const state: SseDecoderState = {
    records: [], strippedBom: false, dataLines: [], eventBytes: 0, includeComments: obj.includeComments ?? false, maxEventBytes,
  };
  let line = "";
  let skipLf = false;
  for (const chunk of obj.chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (skipLf && ch === "\n") { skipLf = false; continue; }
      skipLf = false;
      if (ch === "\r" || ch === "\n") {
        const err = processSseLine(state, line);
        if (err) return errFrom(err);
        line = "";
        if (ch === "\r") skipLf = true;
      } else line += ch;
    }
  }
  if (line.length > 0) {
    const err = processSseLine(state, line);
    if (err) return errFrom(err);
  }
  flushSseEvent(state);
  return okEnvelope({ records: state.records });
}

function classifyParsedTurnEvent(ev: ProtocolTurnEventInput, parsed: unknown): { decision: ProtocolCommitDecision; bodyVeto: boolean } {
  if (!isPlainObject(parsed)) return { decision: commitCode("opaque_or_unknown"), bodyVeto: false };
  const bodyVeto = isBodyReplayVetoObject(parsed, true);
  const resp = isPlainObject(parsed.response) ? parsed.response : undefined;
  const replayUnsafe = (parsed.replayUnsafe !== undefined && parsed.replayUnsafe !== false)
    || (resp?.replayUnsafe !== undefined && resp.replayUnsafe !== false);
  if (replayUnsafe) return { decision: commitCode("replay_unsafe"), bodyVeto };
  if (typeof parsed.type !== "string" || (ev.event && ev.event !== parsed.type)) {
    return { decision: commitCode("opaque_or_unknown"), bodyVeto };
  }
  return { decision: classifyEventPayload(parsed.type, parsed), bodyVeto };
}

export function evaluateTurnSequenceImpl(request: ProtocolEvaluateTurnRequest): ProtocolEvaluateTurnResponse {
  const maxBufferedBytes = request.maxBufferedBytes ?? DEFAULT_MAX_SSE_FRAME_BYTES;
  const maxBufferedChunks = request.maxBufferedChunks ?? DEFAULT_MAX_BUFFERED_CHUNKS;
  let sealReason: ProtocolSealReason | undefined;
  let committed: ProtocolCommitReason | undefined;
  let terminalAccepted: ProtocolTerminalKind | undefined;
  let bufferedBytes = 0;
  let bufferedChunks = 0;

  const seal = (reason: ProtocolSealReason) => { sealReason ??= reason; };
  const settledDecision = (): ProtocolCommitDecision | undefined =>
    committed ? { kind: "committed", reason: committed }
      : terminalAccepted ? { kind: "accepted_terminal", terminal: terminalAccepted } : undefined;
  if (request.shouldRetryHeader && request.shouldRetryHeader.trim().toLowerCase() === "false") seal("header_veto");

  const decisions: ProtocolCommitDecision[] = [];
  for (const ev of request.events ?? []) {
    const existing = settledDecision();
    if (existing && sealReason !== undefined) { decisions.push(existing); continue; }
    if (!existing) {
      bufferedChunks += 1;
      bufferedBytes += ev.rawBytes ?? utf8Encoder.encode(ev.data).length;
      if (bufferedBytes > maxBufferedBytes) committed = { code: "buffer_limit_exceeded", maxBytes: maxBufferedBytes, actualBytes: bufferedBytes };
      else if (bufferedChunks > maxBufferedChunks) committed = { code: "chunk_limit_exceeded", maxChunks: maxBufferedChunks, actualChunks: bufferedChunks };
    }
    const byteSettled = settledDecision();
    if (byteSettled) {
      seal(byteSettled.kind === "committed" ? "committed_output" : "non_replayable");
      decisions.push(byteSettled);
      continue;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(ev.data); } catch { parsed = undefined; }
    const { decision, bodyVeto } = classifyParsedTurnEvent(ev, parsed);
    if (bodyVeto) seal("body_veto");
    if (decision.kind === "committed") { committed = decision.reason; seal("committed_output"); }
    else if (decision.kind === "accepted_terminal") { terminalAccepted = decision.terminal; seal("non_replayable"); }
    decisions.push(decision);
  }
  if (request.sealNonReplayable) seal("non_replayable");
  return {
    sealed: sealReason !== undefined,
    ...(sealReason !== undefined ? { sealReason } : {}),
    outputCommitted: committed !== undefined,
    canReplay: sealReason === undefined && committed === undefined && terminalAccepted === undefined,
    decisions,
  };
}

export function decodeEvaluateTurnRequest(raw: unknown): DecodeResult<ProtocolEvaluateTurnRequest> {
  const checked = requireObj(raw, TURN_REQ_KEYS, "turn request must be an object");
  if (!checked.ok) return checked;
  const obj = checked.value;
  const shouldRetryHeader = decodeOptStr(obj, "shouldRetryHeader");
  if (!shouldRetryHeader.ok) return shouldRetryHeader;
  const maxBufferedBytes = decodeOptU64(obj, "maxBufferedBytes");
  if (!maxBufferedBytes.ok) return maxBufferedBytes;
  const maxBufferedChunks = decodeOptU64(obj, "maxBufferedChunks");
  if (!maxBufferedChunks.ok) return maxBufferedChunks;
  if (obj.sealNonReplayable !== undefined && typeof obj.sealNonReplayable !== "boolean") return invalidJson("sealNonReplayable must be a boolean");
  const events: ProtocolTurnEventInput[] = [];
  if (obj.events !== undefined) {
    if (!Array.isArray(obj.events)) return invalidJson("events must be an array");
    for (const ev of obj.events) {
      const evChecked = requireObj(ev, TURN_EVENT_KEYS, "event must be an object");
      if (!evChecked.ok) return evChecked;
      const event = decodeOptStr(evChecked.value, "event");
      if (!event.ok) return event;
      if (typeof evChecked.value.data !== "string") return invalidJson("event.data must be a string");
      const rawBytes = decodeOptU64(evChecked.value, "rawBytes");
      if (!rawBytes.ok) return rawBytes;
      events.push({
        ...(event.value !== undefined ? { event: event.value } : {}),
        data: evChecked.value.data,
        ...(rawBytes.value !== undefined ? { rawBytes: rawBytes.value } : {}),
      });
    }
  }
  return decOk({
    ...(shouldRetryHeader.value !== undefined ? { shouldRetryHeader: shouldRetryHeader.value } : {}),
    events,
    sealNonReplayable: obj.sealNonReplayable ?? false,
    ...(maxBufferedBytes.value !== undefined ? { maxBufferedBytes: maxBufferedBytes.value } : {}),
    ...(maxBufferedChunks.value !== undefined ? { maxBufferedChunks: maxBufferedChunks.value } : {}),
  });
}
