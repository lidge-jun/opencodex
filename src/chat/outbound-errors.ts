import { applyReplayRefusalClientHeaders, applyTerminalRefusalClientHeaders, isReplayRefusalCode, replayRefusedStatus, REPLAY_REFUSED_STATUS, REPLAY_REFUSAL_MESSAGE, withheldReplayDiagnostic, terminalReplayVetoStatus } from "../lib/upstream-retry";
import { ownedChatErrorPayload, CLIENT_ERROR_CONTRACTS, ownedFailureVerdict, proxyMessagePresentation, type ClientErrorContract } from "../lib/client-error-body";
import { isDefiniteContextOverflow } from "../lib/context-overflow-verdict";
import { isThroughputLimitText } from "../claude/outbound";
import { legacyFailureVerdict, legacyStreamErrorStatus as streamErrorStatus, type ChatReplayVeto, type FailureVerdictSink } from "./failure-verdict";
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
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../responses/incomplete-reason";
import { truncationReasonFor } from "../responses/truncated-stop-reason";
import type { Rec } from "./outbound-wire";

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

/** Details a streamed Chat failure carries into its error frame. */
export interface ChatCompletionsStreamFailure {
  contract?: ClientErrorContract;
  proxyAuthored?: boolean;
  /** The error this process wrote, with its real status: its type and code are not reclassified. */
  ownedFailure?: boolean;
  replayVeto?: ChatReplayVeto;
  sourceStatus?: number;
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
  if (details?.ownedFailure) {
    return { payload: chatCompletionsErrorBody(details.status ?? 502, redactSecretString(message), details.type, details.code), bounded: false };
  }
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

const GENERIC_FAILURE_CODES = new Set(["", "server_error", "upstream_error", "upstream_server_error"]);
const GENERIC_FAILURE_TYPES = new Set(["", "server_error", "upstream_error", "api_error", "error"]);

// The legacy verdict infers status from text and may collapse a specific refusal into a generic 502.
function isRepeatableStreamFailure(details: ChatCompletionsStreamFailure | undefined, code: string | null): boolean {
  const status = details?.sourceStatus ?? details?.status;
  return !details?.replayVeto && (status === undefined || status >= 500)
    && GENERIC_FAILURE_TYPES.has(details?.type ?? "")
    && GENERIC_FAILURE_CODES.has(details?.code ?? "") && GENERIC_FAILURE_CODES.has(code ?? "");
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
  if ((details?.replayVeto === "preserve_error" || details?.ownedFailure) && details.status !== undefined) verdict.status = details.status;
  const error = legacy.payload.error as { message: string; type: string; code: string | null };
  const payload: Rec = details?.proxyAuthored ? legacy.payload : ownedChatErrorPayload({
    status: verdict.status, type: error.type, code: error.code, contract: details?.contract,
    brokeMidStream: streamed && isRepeatableStreamFailure(details, error.code),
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
  const owned = ownedFailureVerdict(proxyErrorContext, message, { type, code });
  if (owned) {
    return { message: owned.message, details: { code, type, status: owned.status, ownedFailure: true,
      ...(retryable === false || error.retryable === false ? { replayVeto: "preserve_error" as const } : {}) } };
  }
  const explicitVeto = (retryable === false || error.retryable === false) && !isTerminalRefusalCode(code) && code !== "translation_buffer_limit";
  const reportedStatus = typeof error.status === "number" ? error.status : sourceStatus;
  if (explicitVeto) {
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
      sourceStatus: reportedStatus,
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
  // Some upstreams report "length" instead of "max_output_tokens" for output caps.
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

export function refusalTranslationError(): ChatCompletionsStreamError {
  // Never include provider-controlled refusal text or correlation IDs in diagnostics.
  return new ChatCompletionsStreamError("upstream refusal representations are inconsistent", {
    type: "upstream_error",
    code: "invalid_refusal",
  });
}

export function collectedChatError(error: Rec, sink?: FailureVerdictSink): ChatCompletionsStreamError {
  const verdict = sink?.verdict ?? legacyFailureVerdict({
    error: {
      message: typeof error.message === "string" ? error.message : "upstream request failed",
      type: typeof error.type === "string" ? error.type : "server_error",
      code: typeof error.code === "string" ? error.code : null,
    },
  });
  return new ChatCompletionsStreamError(verdict.message, verdict);
}
