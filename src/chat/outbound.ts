import { applyReplayRefusalClientHeaders, applyTerminalRefusalClientHeaders, isReplayRefusalCode, replayRefusedStatus, REPLAY_REFUSED_STATUS, REPLAY_REFUSAL_MESSAGE, withheldReplayDiagnostic, terminalReplayVetoStatus } from "../lib/upstream-retry";
import { boundedServiceTier } from "../lib/response-service-tier";
import { isLikelyRealAnthropicThinkingSignature } from "../responses/reasoning-envelope";
import { ownedChatErrorPayload, CLIENT_ERROR_CONTRACTS, hasProxyErrorMessage, hasProxyIncomplete, proxyMessagePresentation, type ClientErrorContract } from "../lib/client-error-body";
import { isDefiniteContextOverflow } from "../lib/context-overflow-verdict";
import { isThroughputLimitText } from "../claude/outbound";
import { legacyFailureVerdict, legacyStreamErrorStatus as streamErrorStatus, type ChatReplayVeto, type FailureVerdictSink } from "./failure-verdict";
/**
 * Chat Completions outbound: internal /v1/responses output -> OpenAI Chat Completions shapes.
 *
 * Wire contract for GitHub Copilot App / OpenAI-compatible clients:
 *  - Streaming: `data: {choices:[{delta:...}]}` frames ending with `data: [DONE]`
 *  - Non-streaming: `{ id, object:"chat.completion", choices:[{message}], usage }`
 */
type Rec = Record<string, unknown>;

import { decodeServerSentEvents } from "../lib/sse-decoder";
import {
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
  type TranslatorTransientReservation,
} from "../lib/translator-budget";
import {
  classifyError,
  cyberPolicyErrorType,
  CYBER_POLICY_ERROR_CODE,
  isCyberPolicyCode,
  isCyberPolicyMessage,
  isTerminalRefusalCode,
  UNDECLARED_TOOL_CALL_ERROR_CODE,
} from "../lib/errors";
import { redactSecretString } from "../lib/redact";
import { normalizedClientExtraContent } from "../responses/provider-opaque-metadata";
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../responses/incomplete-reason";
import { truncationReasonFor } from "../responses/truncated-stop-reason";
import { createSseBlockBuffer, sseDataPayload } from "../server/sse-payload-rewrite";
import { reasoningDetailEntriesForItem } from "./reasoning-details";

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function uuid(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function completionId(): string {
  return `chatcmpl-${uuid().slice(0, 24)}`;
}

/** Responses usage (inclusive input_tokens) -> Chat Completions usage. */
export function chatCompletionsUsage(usage: unknown): Rec {
  const u = isRec(usage) ? usage : {};
  const details = isRec(u.input_tokens_details) ? u.input_tokens_details : {};
  const prompt = typeof u.input_tokens === "number" ? u.input_tokens : 0;
  const completion = typeof u.output_tokens === "number" ? u.output_tokens : 0;
  const cached = typeof details.cached_tokens === "number" ? details.cached_tokens : 0;
  const out: Rec = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  // Detail objects are always emitted (zero defaults) so strict OpenAI-compatible
  // clients that require them (see responsesUsage in src/bridge.ts) never fail on
  // routed providers that report no cache/reasoning numbers.
  out.prompt_tokens_details = { cached_tokens: cached };
  const outDetails = isRec(u.output_tokens_details) ? u.output_tokens_details : {};
  const reasoning = typeof outDetails.reasoning_tokens === "number" ? outDetails.reasoning_tokens : 0;
  out.completion_tokens_details = { reasoning_tokens: reasoning };
  return out;
}

export function chatCompletionsErrorBody(
  status: number,
  message: string,
  type?: string,
  code?: string | null,
): Rec {
  if (isCyberPolicyCode(code) || isCyberPolicyMessage(message)) {
    return {
      error: {
        message,
        type: cyberPolicyErrorType(type),
        param: null,
        code: CYBER_POLICY_ERROR_CODE,
      },
    };
  }
  return {
    error: {
      message,
      type: type ?? "invalid_request_error",
      param: null,
      code: code !== undefined
        ? code
        : status === 401 ? "invalid_api_key"
          : status === 404 ? "model_not_found"
          : status === 429 ? "rate_limit_exceeded"
          : null,
    },
  };
}

export function chatCompletionsErrorResponse(
  status: number,
  message: string,
  type?: string,
  code?: string | null,
): Response {
  const body = chatCompletionsErrorBody(status, message, type, code);
  const err = body.error as { code?: string | null };
  const finalStatus = err.code === CYBER_POLICY_ERROR_CODE ? 400 : status;
  return new Response(JSON.stringify(body), {
    status: finalStatus,
    headers: { "Content-Type": "application/json" },
  });
}

/** Thrown when a Chat Completions SSE stream ends in a typed failure/truncation. */
export class ChatCompletionsStreamError extends Error {
  readonly status: number;
  readonly type: string;
  readonly code: string | null;

  constructor(message: string, options: { status?: number; type?: string; code?: string | null } = {}) {
    super(message);
    this.name = "ChatCompletionsStreamError";
    this.status = options.status ?? 502;
    this.type = options.type ?? "server_error";
    this.code = options.code ?? null;
  }
}

export function isChatCompletionsStreamError(err: unknown): err is ChatCompletionsStreamError {
  return err instanceof ChatCompletionsStreamError;
}


export function dataFrame(payload: Rec | "[DONE]"): string {
  if (payload === "[DONE]") return "data: [DONE]\n\n";
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function chunkBase(id: string, model: string, created: number): Rec {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [],
  };
}

export function appendedUtf8Bytes(previous: string, previousBytes: number, fragment: string): number {
  let nextBytes = previousBytes + Buffer.byteLength(fragment);
  const previousLast = previous.charCodeAt(previous.length - 1);
  const fragmentFirst = fragment.charCodeAt(0);
  if (previousLast >= 0xd800 && previousLast <= 0xdbff
    && fragmentFirst >= 0xdc00 && fragmentFirst <= 0xdfff) {
    // Buffer implementations disagree on the encoded size of an isolated surrogate. Measure
    // the join delta so incremental accounting equals the completed scalar on every runtime.
    const tail = previous[previous.length - 1]!;
    const head = fragment[0]!;
    nextBytes += Buffer.byteLength(tail + head) - Buffer.byteLength(tail) - Buffer.byteLength(head);
  }
  return nextBytes;
}

/** Details a streamed Chat failure carries into its error frame. */
export interface ChatCompletionsStreamFailure {
  contract?: ClientErrorContract;
  proxyAuthored?: boolean;
  replayVeto?: ChatReplayVeto;
  code?: string | null;
  type?: string;
  status?: number;
}

/**
 * The `data: {error}` payload a streamed Chat failure ends with, and whether it is one of the
 * fixed, bounded failures that must be delivered even when the translation budget is exhausted.
 * Provider text is redacted; the two fixed failures carry no provider text at all.
 */
function legacyChatCompletionsStreamErrorPayload(
  message: string,
  details?: ChatCompletionsStreamFailure,
): { payload: Rec; bounded: boolean } {
  const translatorOverflow = details?.code === "translation_buffer_limit";
  const safeMessage = translatorOverflow ? "upstream translation buffer exceeded the safe limit"
    : details?.code === "invalid_refusal" ? "upstream refusal representations are inconsistent"
    : redactSecretString(message);
  const statusHint = details?.status ?? streamErrorStatus(safeMessage);
  const classified = classifyError(statusHint, details?.type ?? "upstream_error", safeMessage);
  if (translatorOverflow) {
    classified.code = "translation_buffer_limit";
    // Provider-controlled overflow is an upstream failure on every path:
    // streaming frame, collector, and defensive JSON agree on 502.
    classified.type = "upstream_error";
  } else if (details?.code === "invalid_refusal") {
    classified.code = details.code;
    classified.type = "upstream_error";
  } else if (isCyberPolicyCode(details?.code) || classified.code === CYBER_POLICY_ERROR_CODE) {
    classified.code = CYBER_POLICY_ERROR_CODE;
    classified.type = cyberPolicyErrorType(details?.type);
  } else if (details?.code === UNDECLARED_TOOL_CALL_ERROR_CODE) {
    // The guard's deterministic refusal keeps its wire identity past classifyError's
    // generic 5xx remap — same code the buffered Chat error and the SSE frame carry.
    classified.code = UNDECLARED_TOOL_CALL_ERROR_CODE;
  } else if (details?.code === "structured_output_schema_invalid") {
    classified.code = details.code;
    classified.type = "invalid_request_error";
    classified.message = CLIENT_ERROR_CONTRACTS.structured_output_schema_invalid;
  } else if (isTerminalRefusalCode(details?.code)) {
    // A terminal refusal (e.g. `invalid_prompt` for a plan refusal on a later sidecar iteration)
    // is a client error; its code survives so the client sees the refusal, not a server fault.
    classified.code = details!.code!;
  } else if (details?.code !== undefined && details.code !== null && !classified.code) {
    classified.code = details.code;
  }
  return {
    payload: {
      error: {
        message: classified.message,
        type: classified.type,
        param: null,
        code: classified.code,
      },
    },
    bounded: translatorOverflow || details?.code === "invalid_refusal",
  };
}

export function chatCompletionsStreamErrorPayload(message: string, details?: ChatCompletionsStreamFailure, streamed = true) {
  const refusalCode = isReplayRefusalCode(details?.code) ? details.code : undefined;
  if (refusalCode || details?.replayVeto === true) {
    const status = refusalCode ? replayRefusedStatus(refusalCode, !!details?.replayVeto) : details?.status ?? REPLAY_REFUSED_STATUS;
    const verdict = { status, type: status === 429 && !refusalCode ? "rate_limit_error" : "upstream_error",
      code: refusalCode ?? (status === 429 ? "rate_limit_exceeded" : null),
      message: refusalCode ? REPLAY_REFUSAL_MESSAGE : withheldReplayDiagnostic(status) };
    const payload = chatCompletionsErrorBody(status, verdict.message, verdict.type, verdict.code);
    if (streamed) payload.retryable = !!refusalCode && status !== REPLAY_REFUSED_STATUS;
    return { bounded: true, verdict, payload };
  }
  const legacy = legacyChatCompletionsStreamErrorPayload(message, details?.code === STRUCTURED_OUTPUT_NOT_CONFORMING_REASON
    ? { ...details, status: 502, type: "upstream_error" }
    : details);
  if (details?.code === STRUCTURED_OUTPUT_NOT_CONFORMING_REASON) {
    const error = legacy.payload.error as { message: string; type: string; code: string | null };
    error.code = STRUCTURED_OUTPUT_NOT_CONFORMING_REASON;
    error.type = "upstream_error";
    error.message = CLIENT_ERROR_CONTRACTS.structured_output_not_conforming;
  }
  const verdict = legacyFailureVerdict(legacy.payload);
  if (details?.replayVeto === "preserve_error" && details.status !== undefined) verdict.status = details.status;
  const error = legacy.payload.error as { message: string; type: string; code: string | null };
  const payload: Rec = details?.proxyAuthored ? legacy.payload : ownedChatErrorPayload({
    status: verdict.status, type: error.type, code: error.code, contract: details?.contract,
    evidence: { status: verdict.status, type: error.type, code: error.code ?? undefined, message },
  });
  if (streamed && details?.replayVeto === "preserve_error") payload.retryable = false;
  return { bounded: legacy.bounded, verdict, payload };
}

export function ownedChatErrorResponse(status: number, message: string, type?: string, code?: string | null, contract?: ClientErrorContract, proxyAuthored = false, replayVeto: ChatReplayVeto = false): Response {
  if (isReplayRefusalCode(code) || replayVeto === true) {
    const { verdict, payload } = chatCompletionsStreamErrorPayload(message, { code, status, replayVeto }, false);
    const response = Response.json(payload, { status: verdict.status });
    applyReplayRefusalClientHeaders(response.headers, isReplayRefusalCode(code) ? code : undefined, !!replayVeto);
    return response;
  }
  const legacyBody = chatCompletionsErrorBody(status, message, type, code);
  const legacy = legacyBody.error as { type: string; code: string | null };
  const finalStatus = legacy.code === CYBER_POLICY_ERROR_CODE ? 400 : status;
  const response = new Response(JSON.stringify(proxyAuthored ? legacyBody : ownedChatErrorPayload({ status: finalStatus, type: legacy.type, code: legacy.code, contract,
    evidence: { status: finalStatus, type, code: code ?? undefined, message } })),
    { status: finalStatus, headers: { "Content-Type": "application/json" } });
  if (replayVeto === "preserve_error") applyTerminalRefusalClientHeaders(response.headers);
  return response;
}

const INFERRED_TERMINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);

/** How a Responses `response.failed` error object becomes a streamed Chat failure. */
export function chatCompletionsFailedResponse(error: Rec, retryable?: unknown, sourceStatus?: number, proxyErrorContext?: object): { message: string; details: ChatCompletionsStreamFailure } {
  const message = typeof error.message === "string" ? error.message : "upstream request failed";
  const code = typeof error.code === "string" ? error.code : null;
  const type = typeof error.type === "string" ? error.type : undefined;
  if (code === "structured_output_schema_invalid") {
    return {
      message: CLIENT_ERROR_CONTRACTS.structured_output_schema_invalid,
      details: {
        code,
        type: "invalid_request_error",
        status: 400,
        contract: "structured_output_schema_invalid",
      },
    };
  }
  if (isReplayRefusalCode(code)) {
    return { message, details: { code, replayVeto: retryable === false || error.retryable === false } };
  }
  const explicitVeto = (retryable === false || error.retryable === false) && !isTerminalRefusalCode(code) && code !== "translation_buffer_limit";
  if (explicitVeto) {
    const reportedStatus = typeof error.status === "number" ? error.status : sourceStatus;
    if ((reportedStatus === undefined || reportedStatus === 403)
      && proxyMessagePresentation(proxyErrorContext, message, { type, code }) === "scope") {
      return { message, details: { code, type, status: 403, replayVeto: "preserve_error" } };
    }
    const overflowStatus = reportedStatus && reportedStatus >= 400 ? reportedStatus : 400;
    if ((code === "context_length_exceeded" || !code || code === "server_error" || code === "upstream_server_error")
      && !isThroughputLimitText(message) && isDefiniteContextOverflow(overflowStatus, message)) {
      return { message: CLIENT_ERROR_CONTRACTS.context_overflow, details: { code: "context_length_exceeded",
        type: "invalid_request_error", status: 400, contract: "context_overflow", replayVeto: "preserve_error" } };
    }
  }
  const status = terminalReplayVetoStatus(message, explicitVeto, error.status ?? sourceStatus);
  if (status !== undefined) {
    return { message, details: { code, status, replayVeto: true } };
  }
  return {
    message,
    details: {
      code,
      ...(code === "translation_buffer_limit"
        ? { status: 502, type: "upstream_error" }
        // A terminal refusal code is a 400-class verdict; inferring status from its wording
        // turned a permanent refusal into a retryable 502.
        : { type, ...(isTerminalRefusalCode(code) ? { status: 400 } : {}) }),
    },
  };
}

/**
 * A Responses incomplete reason as the Chat client sees it: a truthful early finish for an
 * output cap or a content filter, and a failure for every other reason (stall, adapter EOF,
 * proxy-synthesized incompletes), which must never look like a clean stop.
 */
export function chatCompletionsIncompleteOutcome(
  reason: unknown,
  message: unknown,
): { finishReason: "length" | "content_filter" } | {
  failMessage: string;
  originalFailMessage: string;
  code?: string;
  type?: string;
  status?: number;
  contract?: ClientErrorContract;
} {
  // Upstream Responses endpoints do not all use OpenAI's `max_output_tokens`: Volcengine Ark
  // (Coding Plan `/responses`) sends `incomplete_details.reason: "length"` for a hit output cap.
  // Read the reason through the shared truncation vocabulary so such a turn ends with
  // finish_reason "length" instead of a 502. Proxy reasons (adapter_eof, upstream_stall_timeout,
  // missing_terminal_event) are not in that vocabulary and still fail.
  if (reason === STRUCTURED_OUTPUT_NOT_CONFORMING_REASON) {
    return {
      failMessage: CLIENT_ERROR_CONTRACTS.structured_output_not_conforming,
      originalFailMessage: CLIENT_ERROR_CONTRACTS.structured_output_not_conforming,
      code: STRUCTURED_OUTPUT_NOT_CONFORMING_REASON,
      type: "upstream_error",
      status: 502,
      contract: "structured_output_not_conforming",
    };
  }
  const truncation = typeof reason === "string" ? truncationReasonFor(reason) : undefined;
  if (truncation === "max_output_tokens") return { finishReason: "length" };
  if (truncation === "content_filter") return { finishReason: "content_filter" };
  const why = typeof reason === "string" ? reason : "unknown";
  return {
    failMessage: CLIENT_ERROR_CONTRACTS.stream_incomplete,
    originalFailMessage: typeof message === "string" && message.length > 0
      ? message
      : `upstream stream ended early (${why})`,
  };
}

function refusalTranslationError(): ChatCompletionsStreamError {
  // Never include provider-controlled refusal text or correlation IDs in diagnostics.
  return new ChatCompletionsStreamError("upstream refusal representations are inconsistent", {
    type: "upstream_error",
    code: "invalid_refusal",
  });
}

/**
 * Streaming: Responses SSE bytes -> Chat Completions SSE bytes.
 */
export function responsesSseToChatCompletionsSse(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  opts: {
    translatorBudget: TranslatorBudget; failureVerdictSink?: FailureVerdictSink; proxyErrorContext?: object;
    /** The client set `stream_options.include_usage`: a failed terminal's usage precedes its error frame. */
    includeUsage?: boolean;
  },
): ReadableStream<Uint8Array> {
  const translatorBudget = opts.translatorBudget;
  const encoder = new TextEncoder();
  let terminated = false;
  let cancelled = false;
  let started = false;
  let sawToolUse = false;
  // The upstream response-level service-tier echo (xAI Priority Processing, OpenAI
  // fast tier), captured from any response event and stamped on every emitted chunk,
  // matching how the source annotates its own streamed chat chunks.
  let serviceTier: string | undefined;
  const id = completionId();
  const created = Math.floor(Date.now() / 1000);
  // tool call_id -> streaming index (OpenAI requires stable indices per tool call)
  const toolIndexByCallId = new Map<string, number>();
  const toolIndexByItemId = new Map<string, number>();
  const toolCallIdByIndex = new Map<number, string>();
  const toolNameByIndex = new Map<number, string>();
  const toolArgumentsByIndex = new Map<number, string>();
  const toolArgumentBytesByIndex = new Map<number, number>();
  const emittedToolIndexes = new Set<number>();
  let nextToolIndex = 0;
  let sseIterator: AsyncGenerator<{ event?: string; data: string }> | undefined;
  const upstreamAbort = new AbortController();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let failed = false;
  let emittedFrames = 0;
  let stepping = false;
  let decoderStarted = false;
  // Raw output/content positions are the ordering authority; IDs only constrain identity.
  // Charge a fixed entry allowance as well as keys/IDs so empty parts remain bounded.
  const refusalEntryBytes = 64;
  const refusalItems = new Map<number, {
    id?: string;
    parts: Map<number, { text: string; bytes: number; present: boolean }>;
  }>();
  const refusalIndexById = new Map<string, number>();
  let refusalMetadataBytes = 0;
  let refusalTextBytes = 0;
  const releaseRefusals = () => {
    refusalItems.clear();
    refusalIndexById.clear();
    translatorBudget.releaseRetained(refusalMetadataBytes, { kind: "item_ids" });
    translatorBudget.releaseRetained(refusalTextBytes, { kind: "retained_collectors" });
    refusalMetadataBytes = 0;
    refusalTextBytes = 0;
  };
  const position = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw refusalTranslationError();
    }
    return value;
  };
  const chargeRefusalMetadata = (bytes: number) => {
    translatorBudget.chargeRetained(bytes, { kind: "item_ids" });
    refusalMetadataBytes += bytes;
  };
  const refusalItem = (outputIndex: unknown, source: Rec, idField: string) => {
    const index = position(outputIndex);
    const hasId = Object.hasOwn(source, idField);
    const candidate = source[idField];
    if (hasId && typeof candidate !== "string") throw refusalTranslationError();
    let item = refusalItems.get(index);
    if (!item) {
      chargeRefusalMetadata(refusalEntryBytes + Buffer.byteLength(String(index)));
      item = { parts: new Map() };
      refusalItems.set(index, item);
    }
    if (hasId && typeof candidate === "string") {
      const knownIndex = refusalIndexById.get(candidate);
      if (knownIndex !== undefined && knownIndex !== index) throw refusalTranslationError();
      if (item.id !== undefined && item.id !== candidate) throw refusalTranslationError();
      if (item.id === undefined) {
        chargeRefusalMetadata(refusalEntryBytes + Buffer.byteLength(candidate));
        item.id = candidate;
        refusalIndexById.set(candidate, index);
      }
    }
    return item;
  };
  const retainRefusal = (outputIndex: unknown, contentIndex: unknown, source: Rec,
    idField: string, evidence: Rec, field: string, delta = false) => {
    const item = refusalItem(outputIndex, source, idField);
    const index = position(contentIndex);
    let part = item.parts.get(index);
    if (!part) {
      chargeRefusalMetadata(refusalEntryBytes + Buffer.byteLength(String(index)));
      part = { text: "", bytes: 0, present: false };
      item.parts.set(index, part);
    }
    if (!Object.hasOwn(evidence, field)) {
      if (delta) throw refusalTranslationError();
      return;
    }
    const candidate = evidence[field];
    if (typeof candidate !== "string") throw refusalTranslationError();
    part.present = true;
    if (!delta) {
      // Equal, empty, and stale-prefix snapshots add no evidence; never erase deltas.
      if (part.text.startsWith(candidate)) return;
      if (!candidate.startsWith(part.text)) throw refusalTranslationError();
    }
    const nextBytes = delta ? appendedUtf8Bytes(part.text, part.bytes, candidate) : Buffer.byteLength(candidate);
    const reservation = translatorBudget.reserveTransient(nextBytes, { kind: "retained_collectors" });
    try {
      const next = delta ? part.text + candidate : candidate;
      reservation.commitRetained();
      translatorBudget.releaseRetained(part.bytes, { kind: "retained_collectors" });
      refusalTextBytes += nextBytes - part.bytes;
      part.text = next;
      part.bytes = nextBytes;
    } catch (error) {
      reservation.release();
      throw error;
    }
  };
  const snapshotRefusalItem = (outputIndex: unknown, item: Rec) => {
    const existing = typeof outputIndex === "number" ? refusalItems.get(outputIndex) : undefined;
    // Sparse final snapshots may omit type/content but cannot change a known ID.
    if (Object.hasOwn(item, "id")
      && (existing || (typeof item.id === "string" && refusalIndexById.has(item.id)))) {
      refusalItem(outputIndex, item, "id");
    }
    if (item.type !== "message") {
      if (existing && existing.parts.size > 0 && item.type !== undefined) throw refusalTranslationError();
      return;
    }
    // Only an item that actually carries refusal content belongs in the refusal ledger.
    // The exit used to be the position guard alone, so every message that had an index
    // was enrolled — ordinary assistant text included — and the id/index consistency
    // checks inside refusalItem() then governed streams containing no refusal at all.
    // One index legitimately carrying two item ids was then fatal: a bridge that flushes
    // a hidden reasoning envelope at the index of a still-open message failed a healthy
    // turn with invalid_refusal. `existing` keeps a ledger already opened by real refusal
    // evidence under the same scrutiny as before. The non-streaming collector below has
    // always scoped itself this way; this is the streaming path catching up.
    const hasRefusalPart = Array.isArray(item.content)
      && item.content.some(part => isRec(part) && part.type === "refusal");
    if (!existing && !hasRefusalPart) return;
    const known = refusalItem(outputIndex, item, "id");
    if (!Array.isArray(item.content)) return;
    item.content.forEach((part: unknown, contentIndex: number) => {
      if (!isRec(part)) return;
      if (part.type === "refusal") {
        retainRefusal(outputIndex, contentIndex, item, "id", part, "refusal");
      } else if (part.type !== undefined && known.parts.has(contentIndex)) {
        throw refusalTranslationError();
      }
    });
  };
  const snapshotRefusals = (response: Rec) => {
    if (!Array.isArray(response.output)) return;
    response.output.forEach((item: unknown, outputIndex: number) => {
      if (isRec(item)) snapshotRefusalItem(outputIndex, item);
    });
  };
  let terminalBatch: Array<{ frame: Uint8Array; reservation: TranslatorTransientReservation }> | undefined;
  const queuedLiveFrameBytes: number[] = [];
  const enqueueLiveFrame = (frame: Uint8Array) => {
    const reservation = translatorBudget.reserveTransient(frame.byteLength, { kind: "live_transient" });
    controller.enqueue(frame);
    reservation.commitRetained();
    queuedLiveFrameBytes.push(frame.byteLength);
  };
  const releaseDeliveredFrame = () => {
    const bytes = queuedLiveFrameBytes.shift();
    if (bytes !== undefined) translatorBudget.releaseRetained(bytes, { kind: "live_transient" });
  };
  const closeToolCalls = () => {
    for (const callId of toolIndexByCallId.keys()) translatorBudget.closeCall(callId);
  };
  const replaceToolArguments = (toolIndex: number, next: string) => {
    const previous = toolArgumentsByIndex.get(toolIndex) ?? "";
    if (previous === next && toolArgumentsByIndex.has(toolIndex)) return;
    const previousBytes = toolArgumentBytesByIndex.get(toolIndex) ?? 0;
    const nextBytes = Buffer.byteLength(next);
    const callId = toolCallIdByIndex.get(toolIndex);
    const scope = { kind: "tool_args" as const, ...(callId ? { callId } : {}) };
    const reservation = translatorBudget.reserveTransient(nextBytes, scope);
    toolArgumentsByIndex.set(toolIndex, next);
    toolArgumentBytesByIndex.set(toolIndex, nextBytes);
    reservation.commitRetained();
    translatorBudget.releaseRetained(previousBytes, scope);
  };
  const appendToolArguments = (toolIndex: number, fragment: string) => {
    const previous = toolArgumentsByIndex.get(toolIndex) ?? "";
    const previousBytes = toolArgumentBytesByIndex.get(toolIndex) ?? 0;
    const nextBytes = appendedUtf8Bytes(previous, previousBytes, fragment);
    const callId = toolCallIdByIndex.get(toolIndex);
    const scope = { kind: "tool_args" as const, ...(callId ? { callId } : {}) };
    const reservation = translatorBudget.reserveTransient(nextBytes, scope);
    try {
      const next = previous + fragment;
      toolArgumentsByIndex.set(toolIndex, next);
      toolArgumentBytesByIndex.set(toolIndex, nextBytes);
      reservation.commitRetained();
      translatorBudget.releaseRetained(previousBytes, scope);
    } catch (error) {
      reservation.release();
      throw error;
    }
  };
      const emit = (payload: Rec | "[DONE]") => {
        if (failed) return;
        if (serviceTier !== undefined && isRec(payload) && Array.isArray(payload.choices)) {
          payload.service_tier = serviceTier;
        }
        if (terminalBatch) {
          const serialized = dataFrame(payload);
          const stringReservation = translatorBudget.reserveTransient(Buffer.byteLength(serialized), { kind: "live_transient" });
          try {
            const frame = encoder.encode(serialized);
            const reservation = translatorBudget.reserveTransient(frame.byteLength, { kind: "live_transient" });
            terminalBatch.push({ frame, reservation });
          } finally {
            stringReservation.release();
          }
        } else {
          enqueueLiveFrame(encoder.encode(dataFrame(payload)));
          emittedFrames++;
        }
      };
      const ensureRole = () => {
        if (started) return;
        started = true;
        const frame = chunkBase(id, model, created);
        frame.choices = [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }];
        emit(frame);
      };
      const emitContent = (text: string) => {
        if (!text) return;
        ensureRole();
        const frame = chunkBase(id, model, created);
        frame.choices = [{ index: 0, delta: { content: text }, finish_reason: null }];
        emit(frame);
      };
      const emitReasoning = (text: string) => {
        if (!text) return;
        ensureRole();
        // Many OpenAI-compatible clients accept reasoning_content; harmless if ignored.
        const frame = chunkBase(id, model, created);
        frame.choices = [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }];
        emit(frame);
      };
      // #7429: provider-issued thinking state, one complete frame per finished reasoning item.
      let nextReasoningDetailIndex = 0;
      const emitReasoningDetails = (item: Rec) => {
        const entries = reasoningDetailEntriesForItem(item, nextReasoningDetailIndex, translatorBudget);
        if (entries.length === 0) return;
        nextReasoningDetailIndex += entries.length;
        ensureRole();
        const frame = chunkBase(id, model, created);
        frame.choices = [{ index: 0, delta: { reasoning_details: entries }, finish_reason: null }];
        emit(frame);
      };
      const resolveFinalArguments = (candidate: unknown, streamed: string) => {
        if (typeof candidate !== "string") return streamed;
        // Some compatible providers send an empty final snapshot. Do not let that erase
        // non-empty streamed arguments; genuinely empty calls have no buffered content.
        return candidate.length > 0 || streamed.length === 0 ? candidate : streamed;
      };
      const emitToolCall = (toolIndex: number, callId: string, name: string, args: string, extra?: unknown) => {
        if (!callId || emittedToolIndexes.has(toolIndex)) return;
        emittedToolIndexes.add(toolIndex);
        ensureRole();
        const frame = chunkBase(id, model, created);
        frame.choices = [{
          index: 0,
          delta: {
            tool_calls: [{
              index: toolIndex,
              id: callId,
              type: "function",
              function: { name, arguments: args },
              // Provider-opaque state (a Gemini thought signature) for the client to echo back.
              ...(normalizedClientExtraContent(extra) ?? {}),
            }],
          },
          finish_reason: null,
        }];
        emit(frame);
      };
      const flushPendingToolCalls = () => {
        const pending = [...toolCallIdByIndex.entries()].sort(([a], [b]) => a - b);
        for (const [toolIndex, callId] of pending) {
          emitToolCall(
            toolIndex,
            callId,
            toolNameByIndex.get(toolIndex) ?? "",
            toolArgumentsByIndex.get(toolIndex) ?? "",
          );
        }
      };
      const finish = (finishReason: string, usage: unknown) => {
        if (terminated) return;
        // Admit every pending role/tool/refusal/finish/DONE frame before exposing any
        // of this terminal batch. Serialization and encoded bytes coexist and both count.
        const batch: NonNullable<typeof terminalBatch> = [];
        terminalBatch = batch;
        try {
          flushPendingToolCalls();
          ensureRole();
          for (const [, item] of [...refusalItems.entries()].sort(([a], [b]) => a - b)) {
            for (const [, part] of [...item.parts.entries()].sort(([a], [b]) => a - b)) {
              if (!part.present) continue;
              const refusal = chunkBase(id, model, created);
              refusal.choices = [{ index: 0, delta: { refusal: part.text }, finish_reason: null }];
              emit(refusal);
            }
          }
          const frame = chunkBase(id, model, created);
          frame.choices = [{ index: 0, delta: {}, finish_reason: finishReason }];
          if (usage) frame.usage = chatCompletionsUsage(usage);
          emit(frame);
          emit("[DONE]");
        } catch (error) {
          for (const staged of batch) staged.reservation.release();
          throw error;
        } finally {
          terminalBatch = undefined;
        }
        for (const staged of batch) {
          controller.enqueue(staged.frame);
          staged.reservation.commitRetained();
          queuedLiveFrameBytes.push(staged.frame.byteLength);
          emittedFrames++;
        }
        terminated = true;
        releaseRefusals();
      };
      const fail = (message: string, details?: ChatCompletionsStreamFailure, usage?: unknown) => {
        if (terminated) return;
        // A failed turn ends in an {error} frame, never the finish chunk that carries usage, so an
        // include_usage client gets the failed terminal's usage on its own chunk first.
        if (opts.includeUsage && isRec(usage)) {
          try {
            const frame = chunkBase(id, model, created);
            frame.usage = chatCompletionsUsage(usage);
            emit(frame);
          } catch { /* the error frame below still ends the stream */ }
        }
        terminated = true;
        failed = true;
        releaseRefusals();
        closeToolCalls();
        upstreamAbort.abort(new Error("upstream chat translation failed"));
        try { void sseIterator?.return(undefined).catch(() => {}); } catch { /* already closed */ }
        // OpenAI-compatible clients need a real error event, not a success completion
        // that embeds `[error] ...` text followed by a clean [DONE].
        // Deliver the error frame then close the stream abnormally (no [DONE]).
        // Do not controller.error() — that can drop already-enqueued bytes from consumers
        // like response.text().
        const { payload, bounded, verdict } = chatCompletionsStreamErrorPayload(message, details);
        try {
          const frame = encoder.encode(dataFrame(payload));
          // These fixed, bounded failures must survive even when decoder-owned input
          // still fills the budget. They contain no provider text or IDs.
          if (bounded) controller.enqueue(frame);
          else enqueueLiveFrame(frame);
          if (opts.failureVerdictSink) { opts.failureVerdictSink.verdict = verdict; opts.failureVerdictSink.contract = details?.contract; opts.failureVerdictSink.proxyAuthored = details?.proxyAuthored; opts.failureVerdictSink.replayVeto = details?.replayVeto; }
          emittedFrames++;
        } catch {
          /* controller may already be closed */
        }
        try { controller.close(); } catch { /* already closed */ }
      };

      const handleFrame = (eventName: string, data: Rec) => {
        if (isRec(data.response) && typeof data.response.service_tier === "string") {
          serviceTier = data.response.service_tier;
        }
        switch (eventName) {
          case "response.created":
            ensureRole();
            break;
          case "response.heartbeat":
            ensureRole();
            // A typed Responses heartbeat carries transport liveness, not Chat content. Preserve
            // that signal as an SSE comment so idle-sensitive Chat clients receive bytes without
            // inventing a semantic chunk that parsers, usage counters, or progress watchdogs could
            // mistake for model output.
            enqueueLiveFrame(encoder.encode(": opencodex heartbeat\n\n"));
            emittedFrames++;
            break;
          case "response.output_text.delta": {
            if (typeof data.delta === "string") emitContent(data.delta);
            break;
          }
          case "response.reasoning_summary_text.delta":
          case "response.reasoning_text.delta": {
            if (typeof data.delta === "string") emitReasoning(data.delta);
            break;
          }
          case "response.refusal.delta":
          case "response.refusal.done": {
            const delta = eventName === "response.refusal.delta";
            retainRefusal(data.output_index, data.content_index, data, "item_id", data, delta ? "delta" : "refusal", delta);
            break;
          }
          case "response.content_part.added":
          case "response.content_part.done": {
            const part = isRec(data.part) ? data.part : null;
            if (part?.type === "refusal") {
              retainRefusal(data.output_index, data.content_index, data, "item_id", part, "refusal");
            } else if (typeof data.output_index === "number" && refusalItems.has(data.output_index)) {
              const item = refusalItem(data.output_index, data, "item_id");
              if (part?.type !== undefined && item.parts.has(position(data.content_index))) throw refusalTranslationError();
            }
            break;
          }
          case "response.output_item.added": {
            const item = isRec(data.item) ? data.item : null;
            if (item?.type === "message") {
              snapshotRefusalItem(data.output_index, item);
              // Bind the event-level id only for an index the refusal ledger already
              // tracks. Testing membership directly rather than through position()
              // matters: position() throws on a malformed index, which would add a
              // failure to refusal-free streams instead of removing one.
              if (Object.hasOwn(data, "item_id")
                && typeof data.output_index === "number"
                && refusalItems.has(data.output_index)) {
                refusalItem(data.output_index, data, "item_id");
              }
            }
            if (!item || item.type !== "function_call") break;
            ensureRole();
            sawToolUse = true;
            const callId = typeof item.call_id === "string" ? item.call_id : `call_${uuid().slice(0, 16)}`;
            const name = typeof item.name === "string" ? item.name : "";
            let toolIndex = toolIndexByCallId.get(callId);
            if (toolIndex === undefined) {
              toolIndex = nextToolIndex++;
              toolIndexByCallId.set(callId, toolIndex);
            }
            toolCallIdByIndex.set(toolIndex, callId);
            if (typeof item.id === "string") toolIndexByItemId.set(item.id, toolIndex);
            if (name) toolNameByIndex.set(toolIndex, name);
            translatorBudget.openCall(callId);
            if (!toolArgumentsByIndex.has(toolIndex)) replaceToolArguments(
              toolIndex,
              typeof item.arguments === "string" ? item.arguments : "",
            );
            break;
          }
          case "response.function_call_arguments.delta": {
            if (typeof data.delta !== "string" || data.delta.length === 0) break;
            const itemId = typeof data.item_id === "string" ? data.item_id : undefined;
            const toolIndex = (itemId ? toolIndexByItemId.get(itemId) : undefined)
              ?? (nextToolIndex > 0 ? nextToolIndex - 1 : 0);
            ensureRole();
            appendToolArguments(toolIndex, data.delta);
            break;
          }
          case "response.function_call_arguments.done": {
            const itemId = typeof data.item_id === "string" ? data.item_id : undefined;
            const toolIndex = itemId ? toolIndexByItemId.get(itemId) : undefined;
            if (toolIndex === undefined) break;
            sawToolUse = true;
            const name = typeof data.name === "string" ? data.name : "";
            if (name) toolNameByIndex.set(toolIndex, name);
            const streamedArgs = toolArgumentsByIndex.get(toolIndex) ?? "";
            replaceToolArguments(toolIndex, resolveFinalArguments(data.arguments, streamedArgs));
            break;
          }
          case "response.output_item.done": {
            const item = isRec(data.item) ? data.item : null;
            if (!item) break;
            snapshotRefusalItem(data.output_index, item);
            if (item.type === "message" && Object.hasOwn(data, "item_id")
              && typeof data.output_index === "number"
              && refusalItems.has(data.output_index)) {
              refusalItem(data.output_index, data, "item_id");
            }
            if (item.type === "reasoning") emitReasoningDetails(item);
            if (item.type === "function_call") {
              sawToolUse = true;
              const callId = typeof item.call_id === "string" ? item.call_id : "";
              const name = typeof item.name === "string" ? item.name : "";
              if (!callId) break;
              const itemId = typeof item.id === "string" ? item.id : undefined;
              const existingIndex = toolIndexByCallId.get(callId)
                ?? (itemId ? toolIndexByItemId.get(itemId) : undefined);
              const toolIndex = existingIndex ?? nextToolIndex++;
              toolIndexByCallId.set(callId, toolIndex);
              toolCallIdByIndex.set(toolIndex, callId);
              translatorBudget.openCall(callId);
              if (itemId) toolIndexByItemId.set(itemId, toolIndex);
              if (name) toolNameByIndex.set(toolIndex, name);
              const finalName = name || toolNameByIndex.get(toolIndex) || "";
              const streamedArgs = toolArgumentsByIndex.get(toolIndex) ?? "";
              // A Responses stream can carry incremental/finalized argument events plus an
              // authoritative output_item.done snapshot. Chat Completions tool-call fields are
              // append-only deltas, so forwarding multiple representations corrupts clients that
              // accumulate them. Emit one complete call here; finish() flushes any item whose
              // done event was omitted, and replace-style clients still get a complete object.
              const args = resolveFinalArguments(item.arguments, streamedArgs);
              replaceToolArguments(toolIndex, args);
              emitToolCall(toolIndex, callId, finalName, args, item.extra_content);
            }
            break;
          }
          case "response.completed": {
            const response = isRec(data.response) ? data.response : {};
            snapshotRefusals(response);
            finish(sawToolUse ? "tool_calls" : "stop", response.usage);
            break;
          }
          case "response.incomplete": {
            const response = isRec(data.response) ? data.response : {};
            const details = isRec(response.incomplete_details) ? response.incomplete_details : {};
            const outcome = chatCompletionsIncompleteOutcome(details.reason, details.message);
            if ("finishReason" in outcome) {
              // Truthful OpenAI-compatible finish reasons: the turn ended, just early.
              snapshotRefusals(response);
              finish(outcome.finishReason, response.usage);
            } else {
              // upstream_stall_timeout / adapter_eof / proxy-synthesized incompletes are
              // failures, not early finishes: emit an error frame and close WITHOUT
              // [DONE] instead of a success-looking stop/tool_calls + [DONE].
              const explicitVeto = response.retryable === false || details.retryable === false;
              fail(outcome.originalFailMessage, {
                contract: outcome.contract ?? "stream_incomplete",
                ...(outcome.code ? { code: outcome.code } : {}),
                ...(outcome.type ? { type: outcome.type } : {}),
                ...(outcome.status ? { status: outcome.status } : {}),
                ...(explicitVeto ? { replayVeto: "preserve_error" as const } : {}),
                proxyAuthored: hasProxyIncomplete(opts.proxyErrorContext ?? upstream, details.reason, details.message),
              }, response.usage);
            }
            break;
          }
          case "response.failed": {
            const response = isRec(data.response) ? data.response : {};
            const failure = chatCompletionsFailedResponse(isRec(response.error) ? response.error : {}, response.retryable, undefined, opts.proxyErrorContext);
            fail(failure.message, { ...failure.details, proxyAuthored: hasProxyErrorMessage(opts.proxyErrorContext, failure.message, failure.details) },
              response.usage);
            break;
          }
          default:
            break;
        }
      };

      // Shared spec-shaped SSE decoder: handles CRLF framing, arbitrary chunk boundaries,
      // multi-line data, and a terminal event without a trailing blank line (Sol audit
      // blocker 3 — the hand-rolled "\n\n" splitter misreported those as truncation).
      sseIterator = decodeServerSentEvents(upstream, { signal: upstreamAbort.signal, translatorBudget });
      const step = async () => {
        if (stepping || cancelled) return;
        stepping = true;
        const emittedAtStart = emittedFrames;
        try {
          while (!cancelled && emittedFrames === emittedAtStart) {
            decoderStarted = true;
            const next = await sseIterator!.next();
            if (cancelled) break;
            if (next.done) {
              if (!cancelled && !terminated) {
                fail("upstream stream ended before a terminal frame (truncated response)");
              }
              // Success path: close after [DONE]. Failure path closes inside fail().
              if (!cancelled && terminated && !failed) {
                try { controller.close(); } catch { /* already closed */ }
              }
              break;
            }
            const record = next.value;
            const dataLine = record.data.trim();
            if (!dataLine) continue;
            let data: unknown;
            try { data = JSON.parse(dataLine); } catch { continue; }
            if (!isRec(data)) continue;
            // Responses-compatible gateways may omit the optional SSE event field
            // while retaining the event name in the JSON payload's required type.
            const inferred = !record.event;
            const eventName = record.event || (typeof data.type === "string" ? data.type : "");
            if (!eventName || terminated) continue;
            // An inferred terminal must carry its response object; otherwise EOF fails closed.
            if (inferred && INFERRED_TERMINAL_EVENTS.has(eventName) && !isRec(data.response)) continue;
            handleFrame(eventName, data);
          }
        } catch (err) {
          if (isTranslatorBudgetExceededError(err)) {
            upstreamAbort.abort(err);
            closeToolCalls();
            fail(err.message, { status: 502, type: "upstream_error", code: err.code });
          } else if (isChatCompletionsStreamError(err)) {
            fail(err.message, { status: err.status, type: err.type, code: err.code });
          } else {
            fail(err instanceof Error ? err.message : String(err));
          }
        } finally {
          stepping = false;
        }
      };

  return new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      // Default HWM=1: one Responses event is translated atomically, then upstream
      // decoding pauses until the chat consumer creates demand again.
    },
    pull() {
      releaseDeliveredFrame();
      return step();
    },
    cancel(reason) {
      cancelled = true;
      releaseRefusals();
      while (queuedLiveFrameBytes.length > 0) releaseDeliveredFrame();
      closeToolCalls();
      // Abort first: it cancels the decoder's underlying reader, settling any in-flight
      // read() so the generator's return() below resolves promptly instead of hanging
      // behind an idle upstream (Sol re-verification blocker).
      upstreamAbort.abort(reason);
      if (!decoderStarted) {
        return upstream.cancel(reason).then(() => undefined, () => undefined);
      }
      return sseIterator?.return(undefined).then(() => undefined, () => undefined) ?? Promise.resolve(undefined);
    },
  });
}

/** Non-streaming: /v1/responses JSON -> Chat Completions message JSON. */
export function responsesJsonToChatCompletion(json: unknown, model: string, translatorBudget?: TranslatorBudget): Rec {
  const body = isRec(json) ? json : {};
  const incomplete = isRec(body.incomplete_details) ? body.incomplete_details : {};
  let incompleteFinish: "length" | "content_filter" | undefined;
  if (body.status === "incomplete") {
    const outcome = chatCompletionsIncompleteOutcome(incomplete.reason, undefined);
    if ("finishReason" in outcome) incompleteFinish = outcome.finishReason;
    else if (outcome.code === STRUCTURED_OUTPUT_NOT_CONFORMING_REASON) {
      throw new ChatCompletionsStreamError(outcome.failMessage, {
        status: outcome.status ?? 502,
        type: outcome.type ?? "upstream_error",
        code: outcome.code,
      });
    } else throw new ChatCompletionsStreamError("upstream response ended without a supported completion boundary", {
      code: "upstream_incomplete", type: "upstream_error",
    });
  }
  const output = Array.isArray(body.output) ? body.output : [];
  let content = "";
  let refusal: string | null = null;
  let refusalBytes = 0;
  let reasoning = "";
  let contentBytes = 0;
  let reasoningBytes = 0;
  const toolCalls: Rec[] = [];
  const reasoningDetails: Rec[] = [];
  const append = (previous: string, previousBytes: number, fragment: string): { text: string; bytes: number } => {
    if (!fragment) return { text: previous, bytes: previousBytes };
    const scope = { kind: "retained_collectors" as const };
    const nextBytes = appendedUtf8Bytes(previous, previousBytes, fragment);
    const reservation = translatorBudget?.reserveTransient(nextBytes, scope);
    try {
      const next = previous + fragment;
      reservation?.commitRetained();
      translatorBudget?.releaseRetained(previousBytes, scope);
      return { text: next, bytes: nextBytes };
    } catch (error) {
      reservation?.release();
      throw error;
    }
  };

  for (const raw of output) {
    if (!isRec(raw)) continue;
    if (raw.type === "message" && Array.isArray(raw.content)) {
      for (const part of raw.content) {
        if (isRec(part) && part.type === "output_text" && typeof part.text === "string") {
          ({ text: content, bytes: contentBytes } = append(content, contentBytes, part.text));
        } else if (isRec(part) && part.type === "refusal" && Object.hasOwn(part, "refusal")) {
          if (typeof part.refusal !== "string") throw refusalTranslationError();
          const next = append(refusal ?? "", refusalBytes, part.refusal);
          refusal = next.text;
          refusalBytes = next.bytes;
        }
      }
    } else if (raw.type === "reasoning") {
      const entries = reasoningDetailEntriesForItem(raw, reasoningDetails.length, translatorBudget);
      if (entries.length > 0) {
        translatorBudget?.chargeRetained(Buffer.byteLength(JSON.stringify(entries)), { kind: "retained_collectors" });
        reasoningDetails.push(...entries);
      }
      if (Array.isArray(raw.summary)) {
        for (const part of raw.summary) {
          if (isRec(part) && part.type === "summary_text" && typeof part.text === "string") {
            ({ text: reasoning, bytes: reasoningBytes } = append(reasoning, reasoningBytes, part.text));
          }
        }
      }
      if (Array.isArray(raw.content)) {
        for (const part of raw.content) {
          if (isRec(part) && part.type === "reasoning_text" && typeof part.text === "string") {
            ({ text: reasoning, bytes: reasoningBytes } = append(reasoning, reasoningBytes, part.text));
          }
        }
      }
    } else if (raw.type === "function_call") {
      const call = {
        id: typeof raw.call_id === "string" ? raw.call_id : `call_${uuid().slice(0, 16)}`,
        type: "function",
        function: {
          name: typeof raw.name === "string" ? raw.name : "",
          arguments: typeof raw.arguments === "string" ? raw.arguments : "{}",
        },
        ...(normalizedClientExtraContent(raw.extra_content) ?? {}),
      };
      // A complete buffered call still obeys the same per-call cap as live deltas.
      // Reserve before serializing, then transfer ownership to the complete call.
      // The internal scope stays nonempty even when an upstream call_id is empty.
      const argumentsReservation = translatorBudget?.reserveTransient(Buffer.byteLength(call.function.arguments), {
        kind: "tool_args", callId: `chat_json_${toolCalls.length}`,
      });
      try {
        translatorBudget?.chargeRetained(Buffer.byteLength(JSON.stringify(call)), { kind: "retained_collectors" });
        toolCalls.push(call);
      } finally {
        argumentsReservation?.release();
      }
    }
  }

  const finishReason = incompleteFinish ?? (toolCalls.length > 0 ? "tool_calls" : "stop");

  const message: Rec = {
    role: "assistant",
    content: content || null,
    refusal,
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (reasoningDetails.length > 0) message.reasoning_details = reasoningDetails;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: completionId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: finishReason,
      logprobs: null,
    }],
    usage: chatCompletionsUsage(body.usage),
    // Relay the upstream service-tier echo (xAI Priority Processing, OpenAI fast tier)
    // so a Chat Completions caller can confirm the tier the turn actually used, the
    // same field the Responses lane already relays for responses-wire upstreams.
    ...(typeof body.service_tier === "string" ? { service_tier: body.service_tier } : {}),
  };
}

function flatNumericFields(value: unknown, fields: readonly string[]): Rec {
  const out: Rec = {};
  if (isRec(value)) for (const field of fields) {
    const number = value[field];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) out[field] = number;
  }
  return out;
}
function flatCollectorUsage(value: unknown): Rec | undefined {
  if (!isRec(value)) return undefined;
  const out = flatNumericFields(value, ["prompt_tokens", "completion_tokens", "total_tokens"]);
  for (const [field, counters] of [
    ["prompt_tokens_details", ["cached_tokens", "audio_tokens"]],
    ["completion_tokens_details", ["reasoning_tokens", "audio_tokens", "accepted_prediction_tokens", "rejected_prediction_tokens"]],
  ] as const) {
    const details = flatNumericFields(value[field], counters);
    if (Object.keys(details).length > 0) out[field] = details;
  }
  return out;
}
const FLAT_FINISH_REASONS: ReadonlyMap<string, string> = new Map([
  ["stop", "stop"], ["length", "length"], ["tool_calls", "tool_calls"], ["content_filter", "content_filter"],
  ["function_call", "function_call"], ["error", "error"],
]);
function flatCollectorChoices(value: unknown): Rec[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const first = value[0];
  if (!isRec(first)) return [];
  const choice: Rec = {};
  if (typeof first.finish_reason === "string") choice.finish_reason = FLAT_FINISH_REASONS.get(first.finish_reason) ?? "error";
  if (!isRec(first.delta)) return [choice];
  const original = first.delta;
  const delta: Rec = {};
  for (const field of ["content", "reasoning_content"]) if (typeof original[field] === "string") delta[field] = original[field];
  if (original.refusal !== undefined) {
    // Preserve the collector's invalid-refusal verdict without retaining an invalid object.
    delta.refusal = typeof original.refusal === "string" || original.refusal === null ? original.refusal : false;
  }
  if (Array.isArray(original.reasoning_details)) delta.reasoning_details = original.reasoning_details.filter(isRec).flatMap(detail => {
    const type = detail.type === "reasoning.text" ? "reasoning.text" : detail.type === "reasoning.encrypted" ? "reasoning.encrypted"
      : detail.type === "reasoning.summary" ? "reasoning.summary" : undefined;
    if (!type) return [];
    const entry: Rec = { type };
    if (type === "reasoning.text") {
      if (typeof detail.text === "string") entry.text = detail.text;
      if (typeof detail.signature === "string" && isLikelyRealAnthropicThinkingSignature(detail.signature)) entry.signature = detail.signature;
    } else if (type === "reasoning.summary") {
      if (typeof detail.summary !== "string") return [];
      entry.summary = detail.summary;
    } else if (typeof detail.data === "string") entry.data = detail.data;
    if (typeof detail.format === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,95}-v[1-9][0-9]{0,3}$/.test(detail.format)) entry.format = detail.format;
    if (typeof detail.id === "string" && detail.id.length <= 128
      && /^(?:reasoning[-_]|summary[-_]|rs[-_])[A-Za-z0-9._:-]+$/.test(detail.id)) entry.id = detail.id;
    if (typeof detail.index === "number" && Number.isSafeInteger(detail.index) && detail.index >= 0) entry.index = detail.index;
    return [entry];
  });
  if (Array.isArray(original.tool_calls)) delta.tool_calls = original.tool_calls.filter(isRec).map(tool => {
    const call: Rec = {};
    if (typeof tool.index === "number" && Number.isSafeInteger(tool.index) && tool.index >= 0) call.index = tool.index;
    if (typeof tool.id === "string") call.id = tool.id;
    const fn: Rec = {};
    if (isRec(tool.function)) for (const field of ["name", "arguments"]) if (typeof tool.function[field] === "string") fn[field] = tool.function[field];
    call.function = fn;
    return call;
  });
  choice.delta = delta;
  return [choice];
}

/** Client fields from ordinary chunks needed only by a buffered native collector. */
export class ChatCompletionsCollectorSource {
  private pending: Array<{ wire: string; fields: string; bytes: number }> = [];
  constructor(private readonly budget: TranslatorBudget) {}
  retain(wire: string, chunk: Rec): void {
    const fields = JSON.stringify({ usage: flatCollectorUsage(chunk.usage), service_tier: boundedServiceTier(chunk.service_tier), choices: flatCollectorChoices(chunk.choices) });
    const bytes = Buffer.byteLength(wire) + Buffer.byteLength(fields) + 64;
    this.budget.chargeRetained(bytes, { kind: "retained_collectors" });
    this.pending.push({ wire, fields, bytes });
  }
  take(wire: string): Rec | undefined {
    const next = this.pending[0];
    if (!next || next.wire !== wire) return undefined;
    this.pending.shift();
    this.budget.releaseRetained(next.bytes, { kind: "retained_collectors" });
    return JSON.parse(next.fields) as Rec;
  }
  clear(): void {
    for (const entry of this.pending) this.budget.releaseRetained(entry.bytes, { kind: "retained_collectors" });
    this.pending.length = 0;
  }
}

/** Fold a Chat Completions SSE stream into a final completion JSON. */
export async function collectChatCompletion(
  stream: ReadableStream<Uint8Array>,
  model: string,
  translatorBudget: TranslatorBudget,
  failureVerdictSink?: FailureVerdictSink,
  collectorSource?: ChatCompletionsCollectorSource,
): Promise<Rec> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const buffer = createSseBlockBuffer(translatorBudget);
  let content = "";
  let refusal: string | null = null;
  let reasoning = "";
  const reasoningDetails: Rec[] = [];
  const retainedBytes = { content: 0, refusal: 0, reasoning: 0, reasoningDetails: 0 };
  const toolCalls = new Map<number, { id: string; name: string; arguments: string; argumentBytes: number; extra?: Rec }>();
  // Per-call budget scopes (2 MiB/call enforced by the budget): the map key is the
  // wire index, which is stable across deltas and present before the call id.
  const callScope = (index: number) => `chat_collect_${index}`;
  let finishReason = "stop";
  let usage: unknown;
  let serviceTier: unknown;
  const appendRetained = (key: keyof typeof retainedBytes, previous: string, fragment: string): string => {
    const previousBytes = retainedBytes[key];
    const nextBytes = appendedUtf8Bytes(previous, previousBytes, fragment);
    const reservation = translatorBudget.reserveTransient(nextBytes, { kind: "retained_collectors" });
    try {
      const next = previous + fragment;
      reservation.commitRetained();
      translatorBudget.releaseRetained(previousBytes, { kind: "retained_collectors" });
      retainedBytes[key] = nextBytes;
      return next;
    } catch (error) {
      reservation.release();
      throw error;
    }
  };
  const releaseCollectors = () => {
    translatorBudget.releaseRetained(retainedBytes.content + retainedBytes.refusal + retainedBytes.reasoning
      + retainedBytes.reasoningDetails, { kind: "retained_collectors" });
  };
  try {
    // Share native relay framing, while retaining the collector's existing admission
    // order: release each consumed input frame before accumulating its output fields.
    // CRLF and multiline data obey the same contract as the streaming response.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer.append(decoder.decode(value, { stream: true }));
      for (let frame = buffer.next(); frame; frame = buffer.next()) {
        const data = sseDataPayload(frame.block)?.trim();
        if (!data || data === "[DONE]") continue;
        let decoded: unknown;
        try { decoded = JSON.parse(data); } catch { continue; }
        if (!isRec(decoded)) continue;
        const parsed = collectorSource?.take(data) ?? decoded;
        if (isRec(parsed.error)) {
          if (failureVerdictSink?.verdict) {
            const verdict = failureVerdictSink.verdict;
            throw new ChatCompletionsStreamError(verdict.message, verdict);
          }
          const message = typeof parsed.error.message === "string"
            ? parsed.error.message
            : "upstream request failed";
          const type = typeof parsed.error.type === "string" ? parsed.error.type : "server_error";
          const code = typeof parsed.error.code === "string" ? parsed.error.code : null;
          const status = code === "translation_buffer_limit"
            ? 502
            : isTerminalRefusalCode(code) || isCyberPolicyMessage(message)
              ? 400
              : streamErrorStatus(message);
          const streamError = new ChatCompletionsStreamError(message, {
            status,
            type: code === "translation_buffer_limit" ? "upstream_error" : type,
            code,
          });
          throw streamError;
        }
        if (parsed.usage) usage = parsed.usage;
        if (typeof parsed.service_tier === "string") serviceTier = parsed.service_tier;
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const choice = isRec(choices[0]) ? choices[0] : null;
        if (!choice) continue;
        if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
        const delta = isRec(choice.delta) ? choice.delta : null;
        if (!delta) continue;
        if (typeof delta.content === "string") content = appendRetained("content", content, delta.content);
        if (delta.refusal !== undefined && delta.refusal !== null) {
          if (typeof delta.refusal !== "string") throw refusalTranslationError();
          refusal = appendRetained("refusal", refusal ?? "", delta.refusal);
        }
        if (typeof delta.reasoning_content === "string") reasoning = appendRetained("reasoning", reasoning, delta.reasoning_content);
        // Each entry arrives complete in one frame (#7429), so the fold is a concatenation.
        if (Array.isArray(delta.reasoning_details)) {
          for (const entry of delta.reasoning_details) {
            if (!isRec(entry)) continue;
            const entryBytes = Buffer.byteLength(JSON.stringify(entry));
            translatorBudget.chargeRetained(entryBytes, { kind: "retained_collectors" });
            retainedBytes.reasoningDetails += entryBytes;
            reasoningDetails.push(entry);
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            if (!isRec(tc)) continue;
            const index = typeof tc.index === "number" ? tc.index : 0;
            let current = toolCalls.get(index);
            if (!current) {
              current = { id: "", name: "", arguments: "", argumentBytes: 0 };
              toolCalls.set(index, current);
              translatorBudget.openCall(callScope(index));
            }
            if (typeof tc.id === "string") current.id = tc.id;
            const extra = normalizedClientExtraContent(tc.extra_content);
            if (extra) current.extra = extra;
            const fn = isRec(tc.function) ? tc.function : {};
            // Done-frame final arguments are authoritative last-write-wins snapshots.
            if (typeof fn.name === "string" && fn.name.length > 0) current.name = fn.name;
            if (typeof fn.arguments === "string") {
              const replace = fn.arguments.startsWith("{") || fn.arguments.startsWith("[") || current.arguments.length === 0;
              const nextBytes = replace
                ? Buffer.byteLength(fn.arguments)
                : appendedUtf8Bytes(current.arguments, current.argumentBytes, fn.arguments);
              const reservation = translatorBudget.reserveTransient(nextBytes, { kind: "tool_args", callId: callScope(index) });
              try {
                current.arguments = replace ? fn.arguments : current.arguments + fn.arguments;
                reservation.commitRetained();
                translatorBudget.releaseRetained(current.argumentBytes, { kind: "tool_args", callId: callScope(index) });
                current.argumentBytes = nextBytes;
              } catch (error) {
                reservation.release();
                throw error;
              }
            }
          }
        }
      }
      buffer.compact();
    }
  } catch (error) {
    // Cancel while we still own the reader so a failed collection releases its upstream.
    try { await reader.cancel(error); } catch { /* preserve the original failure */ }
    releaseCollectors();
    // Never leak an open call scope on the error path; the turn budget's
    // dispose is a backstop, not the owner of this transfer.
    for (const index of toolCalls.keys()) translatorBudget.closeCall(callScope(index));
    // Processing-time overflow (per-call or turn cap) gets the same typed
    // contract as read-time overflow: 502 upstream_error.
    if (isTranslatorBudgetExceededError(error)) {
      throw new ChatCompletionsStreamError(error.message, {
        status: 502,
        type: "upstream_error",
        code: error.code,
      });
    }
    if (isChatCompletionsStreamError(error)) throw error;
    throw new ChatCompletionsStreamError(error instanceof Error ? error.message : String(error));
  } finally {
    // Preserve the previous EOF contract: only delimiter-terminated events are collected.
    // A partial final frame is discarded, with its retained input ownership released.
    buffer.clear();
    collectorSource?.clear();
    reader.releaseLock();
  }

  const message: Rec = {
    role: "assistant",
    content: content || null,
    refusal,
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (reasoningDetails.length > 0) message.reasoning_details = reasoningDetails;
  if (toolCalls.size > 0) {
    // Final owner transfer is itself a charging operation: if it overflows,
    // release every copy already charged in this loop and close every scope
    // still open — the error must not escape as a raw budget exception.
    const chargedCopies: number[] = [];
    try {
      message.tool_calls = [...toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, tc]) => {
          const copy = {
          id: tc.id || `call_${uuid().slice(0, 16)}`,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
          ...(tc.extra ?? {}),
          };
          const copyBytes = Buffer.byteLength(JSON.stringify(copy));
          translatorBudget.chargeRetained(copyBytes, { kind: "retained_collectors" });
          chargedCopies.push(copyBytes);
          // The serialized owner is charged; release the per-call accumulation.
          translatorBudget.closeCall(callScope(index));
          return copy;
        });
    } catch (error) {
      releaseCollectors();
      for (const copyBytes of chargedCopies) {
        translatorBudget.releaseRetained(copyBytes, { kind: "retained_collectors" });
      }
      for (const index of toolCalls.keys()) translatorBudget.closeCall(callScope(index));
      if (isTranslatorBudgetExceededError(error)) {
        throw new ChatCompletionsStreamError(error.message, {
          status: 502,
          type: "upstream_error",
          code: error.code,
        });
      }
      throw error;
    }
    if (finishReason === "stop") finishReason = "tool_calls";
  }

  return {
    id: completionId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: finishReason,
      logprobs: null,
    }],
    usage: usage && isRec(usage) ? usage : chatCompletionsUsage(undefined),
    ...(typeof serviceTier === "string" ? { service_tier: serviceTier } : {}),
  };
}
