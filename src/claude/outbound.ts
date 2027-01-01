/**
 * Claude Code outbound: internal /v1/responses output -> Anthropic Messages API shapes.
 *
 * Wire contract pinned in devlog/260711_claude_inbound/003_evidence.md (all Tier 2):
 *  - Transport-only `ping` events may appear at any point, including before
 *    message_start. Semantic framing stays message_start ->
 *    (content_block_start -> deltas -> content_block_stop)* -> message_delta -> message_stop.
 *  - thinking blocks get thinking_delta(s), then one signature_delta containing the
 *    genuine replay signature or a bounded ocxr1 fallback envelope.
 *  - message_delta.usage is cumulative; message_start embeds a full message snapshot.
 *  - errors: {type:"error", error:{type,message}}; may arrive mid-stream after HTTP 200.
 */
import { ownedAnthropicErrorPayload, messagesOverflowPresentation } from "../lib/messages-error-body";
import { proxyMessagePresentation, markProxyError, hasProxyErrorMessage } from "../lib/client-error-body";
import { httpStatusFromTerminalError, UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { isTransientUpstreamStatus } from "../lib/upstream-retry";
import { TRANSLATOR_MAX_TURN_BYTES, TranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../responses/incomplete-reason";
import { messagesTerminalErrorPayload, messagesTerminalReplay } from "./failure-verdict";
import { anthropicIncompleteOutcome, isRec, type Rec, type RefusalMask } from "./outbound-wire";
import { translateResponsesJson } from "./responses-message-json";
import { ResponsesMessageStream, type ResponsesMessageOptions, type StreamFailure } from "./responses-message-stream";

export { collectAnthropicMessage } from "../protocols/encoders/messages-collector";
export {
  anthropicIncompleteOutcome, boundedReasoningIdentity, isClaudeWebSearchToolName,
  messageSnapshot, sanitizeWebSearchInput, sseFrame, webSearchPairFromItem,
} from "./outbound-wire";

/** HTTP status -> Anthropic error taxonomy (010 amendment #4; full official table per devlog 100). */
export function anthropicErrorType(status: number): string {
  switch (status) {
    case 400: return "invalid_request_error";
    case 401: return "authentication_error";
    case 402: return "billing_error";
    case 403: return "permission_error";
    case 404: return "not_found_error";
    case 409: return "conflict_error";
    case 413: return "request_too_large";
    case 429: return "rate_limit_error";
    case 504: return "timeout_error";
    case 529: return "overloaded_error";
    default: return status >= 500 ? "api_error" : "invalid_request_error";
  }
}

/**
 * Claude Code compacts reactively only when an oversized-prompt refusal is worded the way the
 * Anthropic API words it: it looks for `prompt is too long` (or `input is too long for requested
 * model`) in the message and reads `prompt is too long: <actual> tokens > <limit> maximum` for the
 * gap (2.1.288 binary). Routed providers word the same refusal differently, so a
 * context_length_exceeded envelope is rewritten into that form. Counts are carried over only when
 * the upstream states both of them; otherwise the original text is prefixed and no number is
 * guessed. Without this the client ends the turn on a fatal error instead of compacting
 * (devlog/_plan/261009_claude_1m_default/010).
 */
const CLAUDE_PROMPT_TOO_LONG_RE = /prompt is too long|input is too long for requested model/i;
const MAX_OVERFLOW_MESSAGE_CHARS = 64 * 1024;
const STATED_CONTEXT_LIMIT_RE = /maximum context length is (\d+) tokens/i;
const STATED_REQUEST_COUNT_RE = /(?:resulted in|you requested) (\d+) tokens/i;

export function claudePromptTooLongMessage(message: string): string {
  message = message.slice(0, MAX_OVERFLOW_MESSAGE_CHARS);
  if (CLAUDE_PROMPT_TOO_LONG_RE.test(message)) return message;
  const limit = STATED_CONTEXT_LIMIT_RE.exec(message);
  const requested = limit && STATED_REQUEST_COUNT_RE.exec(message.slice(limit.index + limit[0].length));
  if (limit && requested) return `prompt is too long: ${requested[1]} tokens > ${limit[1]} maximum`;
  return `prompt is too long: ${message}`;
}

/** Provider wordings of an oversized-input refusal, for lanes that relay a provider's own error text. */
const CONTEXT_OVERFLOW_TEXT_RE = /prompt is too long|input is too long|context window|context length|maximum context|too many tokens|model token limit/i;

export function isContextOverflowText(message: string): boolean {
  return CONTEXT_OVERFLOW_TEXT_RE.test(message);
}

/**
 * SSE payload rewrite for the native Messages lane: an `error` event that refuses an oversized
 * input gets the Anthropic wording; every other payload passes through byte-identical. The type
 * gate keeps a rate limit that happens to mention the context window untouched.
 */
export function claudeOverflowSsePayload(payload: string): string {
  if (!payload.includes("\"error\"")) return payload;
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { return payload; }
  if (!isRec(parsed) || parsed.type !== "error" || !isRec(parsed.error)) return payload;
  const error = parsed.error;
  const message = typeof error.message === "string" ? error.message : "";
  const sized = error.type === "invalid_request_error" || error.type === "request_too_large";
  if (!sized || isThroughputLimitText(message)) return payload;
  if (!(error.code === "context_length_exceeded" || isContextOverflowText(message))) return payload;
  const next = claudePromptTooLongMessage(message);
  return next === message ? payload : JSON.stringify({ ...parsed, error: { ...error, message: next } });
}

/**
 * A throughput limit that the shared classifier files under context_length_exceeded (its "too many
 * tokens" match also catches "too many tokens per minute"). Worded as an overflow it would make
 * Claude Code compact a conversation that only needs to wait, so it keeps its own text.
 */
const THROUGHPUT_LIMIT_TEXT_RE = /\bper (?:second|minute|hour|day)\b|\brate limit|\bquota\b|\btpm\b/i;

export function isThroughputLimitText(message: string): boolean {
  return THROUGHPUT_LIMIT_TEXT_RE.test(message);
}

/** Codes that say nothing about the cause, so the message decides (#8127). */
/** Generic 5xx responses use `upstream_server_error`; 503 uses `server_is_overloaded`. */
const GENERIC_FAILURE_CODES: ReadonlySet<string> = new Set(["server_error", "upstream_error", "upstream_server_error", "api_error", "internal_error"]);
const NON_OVERFLOW_ERROR_TYPES: ReadonlySet<string> = new Set(["rate_limit_error", "authentication_error", "permission_error"]);
const NON_OVERFLOW_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);
/**
 * Wording that asserts the request itself is over a size limit. Narrower than
 * CONTEXT_OVERFLOW_TEXT_RE on purpose: without a code, a message that only mentions the context
 * window (for example a configuration failure or a validation error) must not make Claude Code
 * compact. Quoted values are removed first, a stated maximum counts only when the stated request
 * is larger, and a negated verdict ("does not exceed") never counts.
 */
const TOO_LONG_TEXT_RE = /\b(?:prompt|input) is too long\b([^.\n]{0,60})/i;
const CONDITIONAL_LEAD_RE = /\b(?:if|whether|unless)\b[^.\n]{0,40}$/i;
const STATED_COUNTS_RE = /maximum context length is (\d+)[^]{0,200}?\b(?:resulted in|you requested|requested) (\d+) tokens/i;
const EXCEEDS_TEXT_RE = /\b(?:input|prompt|request|messages?|conversation)\b[^.\n]{0,60}\bexceed(?:s|ed|ing)?\b[^.\n]{0,40}\b(?:context (?:window|length)|maximum context|token limit)/i;
const NEGATION_RE = /\b(?:not|never|no|neither|nor)\b|n['\u2019]t\b/i;
/** A quoted value inside a message (a field, enum or tool name), ASCII or typographic; an apostrophe inside a word does not open one. */
const QUOTED_SPAN_RE = /(?<!\w)(['"`])[^'"`\n]{1,200}\1(?!\w)|\u2018[^\u2019\n]{1,200}\u2019|\u201c[^\u201d\n]{1,200}\u201d/g;

function assertsOverflow(message: string): boolean {
  const text = message.replace(QUOTED_SPAN_RE, " ");
  const tooLong = TOO_LONG_TEXT_RE.exec(text);
  if (tooLong && !NEGATION_RE.test(tooLong[1] ?? "") && !CONDITIONAL_LEAD_RE.test(text.slice(0, tooLong.index))) return true;
  const counts = STATED_COUNTS_RE.exec(text);
  if (counts && Number(counts[2]) > Number(counts[1])) return true;
  for (const exceeds of text.matchAll(new RegExp(EXCEEDS_TEXT_RE, "gi"))) {
    if (!NEGATION_RE.test(exceeds[0]) && !CONDITIONAL_LEAD_RE.test(text.slice(0, exceeds.index))) return true;
  }
  return false;
}

/**
 * Whether a translated refusal is an oversized-input refusal. A coded context_length_exceeded
 * always is. Some Responses upstreams send the refusal uncoded or as a generic server_error
 * ("Your input exceeds the context window of this model"); as a 502 Claude Code retries it
 * instead of compacting (#8127). Those count only when the wording is an overflow, is not a
 * throughput limit, and the type is not a rate-limit or credential refusal. Any other specific
 * code keeps its own classification.
 */
export function isContextOverflowError(error: { type?: unknown; code?: unknown }, message: string): boolean {
  const code = error.code;
  if (code === "context_length_exceeded") return true;
  if (code != null && !(typeof code === "string" && GENERIC_FAILURE_CODES.has(code))) return false;
  if (typeof error.type === "string" && NON_OVERFLOW_ERROR_TYPES.has(error.type)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number" && NON_OVERFLOW_STATUSES.has(status)) return false;
  return assertsOverflow(message) && !isThroughputLimitText(message);
}

export function anthropicErrorBody(status: number, message: string, type?: string, code?: string): Rec {
  const overflow = code === "context_length_exceeded" && !isThroughputLimitText(message);
  const text = overflow ? claudePromptTooLongMessage(message) : message;
  return { type: "error", error: { type: type ?? anthropicErrorType(status), message: text, ...(code ? { code } : {}) } };
}

export function anthropicErrorResponse(status: number, message: string, type?: string, code?: string): Response {
  return new Response(JSON.stringify(anthropicErrorBody(status, message, type, code)), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Responses usage -> Anthropic usage. Responses `input_tokens` is INCLUSIVE of cache
 * read+write (types.ts convention); Anthropic `input_tokens` excludes both, so
 * subtract the full cache detail (devlog 070 — subtracting reads only inflated the
 * non-cached input Claude Code displays by the write share).
 */
export { anthropicUsage } from "./outbound-wire";

/**
 * The HTTP status a Responses `response.failed` error object maps to on the Anthropic wire.
 * Internal failure envelopes carry the classified {type, code, message} but no numeric status,
 * so it is derived with the same mapping /api/logs uses; a classified 429/401/400 then reaches
 * Claude Code as its real Anthropic error type instead of a retryable overload.
 */
export function anthropicFailedStatus(error: Rec, message: string): number {
  const code = typeof error.code === "string" ? error.code : undefined;
  if (isContextOverflowError(error, message)) return 400;
  return code === "translation_buffer_limit"
    ? 413
    : typeof error.status === "number"
      ? error.status
      : httpStatusFromTerminalError({
        type: typeof error.type === "string" ? error.type : undefined,
        code: typeof error.code === "string" ? error.code : null,
        message,
      });
}

function failedResponse(response: Rec, proxyContext?: object): StreamFailure {
  const error = isRec(response.error) ? response.error : {};
  const message = typeof error.message === "string" ? error.message : "upstream request failed";
  const code = typeof error.code === "string" ? error.code : undefined;
  if (code === "translation_buffer_limit") {
    throw new TranslatorBudgetExceededError("live_transient", TRANSLATOR_MAX_TURN_BYTES);
  }
  const status = anthropicFailedStatus(error, message);
  const deterministic = code === UNDECLARED_TOOL_CALL_ERROR_CODE || code === "structured_output_schema_invalid";
  const fields = { type: typeof error.type === "string" ? error.type : undefined, code };
  const replay = messagesTerminalReplay(error, message, response.retryable === false || error.retryable === false,
    status, proxyMessagePresentation(proxyContext, message, fields) !== undefined);
  return {
    status: replay.status, message, upstreamDerived: !deterministic && !replay.withhold,
    code: deterministic ? code : isContextOverflowError(error, message) ? "context_length_exceeded" : undefined,
    local: hasProxyErrorMessage(proxyContext, message, fields), evidence: { status, message, ...fields }, replay,
  };
}

function projectFailure(failure: StreamFailure, proxyContext?: object) {
  const { status, message, upstreamDerived, code, local, contract, evidence, replay } = failure;
  const type = code === "translation_buffer_limit" ? "request_too_large"
    : upstreamDerived && isTransientUpstreamStatus(status) ? "overloaded_error" : anthropicErrorType(status);
  const legacy = anthropicErrorBody(status, message, type, code);
  const payload = messagesTerminalErrorPayload({ status, type, code, evidence: evidence ?? { status, message },
    overflow: messagesOverflowPresentation((legacy.error as Rec).message),
    condition: code === "context_length_exceeded" && isThroughputLimitText(message) ? "rate_limited" : undefined, contract,
    ...(local ? { localError: markProxyError({ message }, proxyMessagePresentation(proxyContext, message, { type: evidence?.type, code: evidence?.code ?? code })) } : {}),
  }, replay);
  return { payload, legacy };
}

/** Streaming: Responses SSE bytes -> Anthropic Messages SSE bytes. */
export function responsesSseToAnthropicSse(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  opts: ResponsesMessageOptions,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(new ResponsesMessageStream(upstream, model, opts, {
    failed: failedResponse, project: projectFailure,
  }));
}

function jsonOutcome(body: Rec, sawToolUse: boolean): string | Rec {
  if (body.status === "incomplete") {
    const details = isRec(body.incomplete_details) ? body.incomplete_details : {};
    const outcome = anthropicIncompleteOutcome(details.reason, details.message);
    if ("stopReason" in outcome) return outcome.stopReason;
    const message = outcome.failMessage;
    if (outcome.contract === "structured_output_not_conforming") {
      return ownedAnthropicErrorPayload({
        status: 502,
        type: "api_error",
        code: STRUCTURED_OUTPUT_NOT_CONFORMING_REASON,
        evidence: { status: 502, type: "api_error", code: STRUCTURED_OUTPUT_NOT_CONFORMING_REASON, message },
        contract: "structured_output_not_conforming",
      });
    }
    const legacy = anthropicErrorBody(529, message, "overloaded_error");
    return ownedAnthropicErrorPayload({ status: 529, type: "overloaded_error", evidence: { status: 529, message },
      overflow: messagesOverflowPresentation((legacy.error as Rec).message), contract: "stream_incomplete" });
  }
  if (body.status === "completed" && body.end_turn === false && !sawToolUse) {
    const message = "upstream turn ended without a final answer";
    const legacy = anthropicErrorBody(529, message, "overloaded_error");
    return ownedAnthropicErrorPayload({ status: 529, type: "overloaded_error", evidence: { status: 529 },
      localError: markProxyError({ message }), overflow: messagesOverflowPresentation((legacy.error as Rec).message) });
  }
  return sawToolUse ? "tool_use" : "end_turn";
}

/** Non-streaming: /v1/responses JSON -> Anthropic message JSON. */
export function responsesJsonToAnthropicMessage(json: unknown, model: string, translatorBudget?: TranslatorBudget, nativeReasoningTagFor?: (blob: string) => string | undefined, refusalMask?: RefusalMask): Rec {
  return translateResponsesJson(json, model, translatorBudget, nativeReasoningTagFor, jsonOutcome, refusalMask);
}
