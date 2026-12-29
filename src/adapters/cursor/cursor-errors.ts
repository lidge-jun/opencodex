import { redactSecretString } from "../../lib/redact";

const ABSOLUTE_PATH_PATTERN = /(?:\/Users\/[^ "';,]+|\/home\/[^ "';,]+|[A-Za-z]:\\Users\\[^ "';,]+)/g;
// Cursor error messages can contain raw credential key=value pairs beyond what the shared
// redactSecretString covers. We handle the additional transport-specific patterns locally.
const CURSOR_CREDENTIAL_PATTERN = /\b(authorization|auth[_-]?token|cursor[_-]?token)=([^&\s"',;]+)/gi;

function sanitize(value: string): string {
  return redactSecretString(value)
    .replace(CURSOR_CREDENTIAL_PATTERN, "$1=[REDACTED]")
    .replace(ABSOLUTE_PATH_PATTERN, "[REDACTED_PATH]");
}

function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  return String(value ?? "");
}

function errorCode(value: unknown): string {
  if (typeof value !== "object" || !value || !("code" in value)) return "";
  const code = (value as { code?: unknown }).code;
  return code === undefined || code === null ? "" : String(code);
}

/** True when Cursor intentionally cancelled the HTTP/2 stream after a client-tool suspend. */
/**
 * A Cursor stream that ended cleanly at the HTTP/2 layer while a client tool call was still open — no
 * `turnEnded`, no error trailer, just EOF.
 */
export class CursorStreamTruncatedError extends Error {
  constructor(
    public readonly openCallIds: readonly string[],
    public readonly framesReceived: number,
  ) {
    super(
      `Cursor stream ended without terminating the turn; ${openCallIds.length} tool call(s) left incomplete `
      + `(${openCallIds.join(", ")}) after ${framesReceived} frame(s). Arguments may be truncated; the call was not committed.`,
    );
    this.name = "CursorStreamTruncatedError";
  }
}

export const CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX =
  "Cursor stream ended with incomplete tool call(s):";

/** True when Cursor ended the stream with a client tool still open. */
export function isCursorIncompleteToolCallMessage(value: unknown): boolean {
  const message = typeof value === "string" ? value : errorMessage(value);
  const lower = message.toLowerCase();
  return lower.includes(CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX.toLowerCase())
    || lower.includes("tool call(s) left incomplete");
}

/** A cancel-shaped stream failure that WE did not request. */
export class CursorUnexpectedCancelError extends Error {
  // The originating error's transport code (typically `NGHTTP2_CANCEL`), re-exposed so the per-turn
  // `turn-failed` diagnostic still records how the stream actually died.
  public readonly code?: string;

  constructor(public readonly cause?: unknown) {
    super("Cursor connection was cancelled by the server before the turn completed");
    this.name = "CursorUnexpectedCancelError";
    const causeCode = errorCode(cause);
    if (causeCode) this.code = causeCode;
  }
}

/** The assembled root-blob envelope exceeded what Cursor's external workers accept. */
export class CursorRootEnvelopeLimitError extends Error {
  public readonly code = "cursor_root_envelope_limit";
  public readonly status = 400;

  constructor(
    public readonly rootCount: number,
    public readonly rootBytes: number,
    public readonly maxRootCount: number,
    public readonly maxRootBytes: number,
  ) {
    super(
      // No "Cursor invalid request:" prefix here: `safeCursorErrorMessage` adds it for
      // invalid-argument classes, and carrying it in the message produced it twice.
      "the assembled conversation exceeds the replay envelope "
      + `(${rootCount} root blobs / ${rootBytes} bytes against a limit of ${maxRootCount} / ${maxRootBytes}). `
      + "Start a new conversation or reduce the pending tool output.",
    );
    this.name = "CursorRootEnvelopeLimitError";
  }
}

/** The envelope failure is local and deterministic; a retry cannot change the outcome. */
export function isCursorRootEnvelopeError(value: unknown): boolean {
  return value instanceof CursorRootEnvelopeLimitError;
}

export function isCursorBenignCancelError(value: unknown): boolean {
  // An unexpected cancel is never benign, however it is spelled.
  if (value instanceof CursorUnexpectedCancelError) return false;
  const message = errorMessage(value).toLowerCase();
  const code = errorCode(value).toUpperCase();
  if (code === "NGHTTP2_CANCEL") return true;
  if (message.includes("nghttp2_cancel")) return true;
  if (message.includes("cursor stream suspended")) return true;
  return false;
}

/** True when the turn was torn down by an `AbortSignal` rather than by a transport fault. */
export function isCursorAbortError(value: unknown): boolean {
  const message = errorMessage(value).toLowerCase();
  if (message.includes("cursor request was aborted")) return true;
  const name = (value as { name?: unknown })?.name;
  return typeof name === "string" && name === "AbortError";
}

/** True when Cursor Connect rejected the turn with invalid_argument. */
export function isCursorInvalidArgumentError(value: unknown): boolean {
  const code = errorCode(value).toLowerCase();
  if (code === "invalid_argument") return true;
  const message = errorMessage(value).toLowerCase();
  return message.includes("invalid_argument");
}

const QUOTA_RATE_CUES = ["too many requests", "quota", "rate limit", "rate-limit", "throttl"];
// A bare `resource_exhausted` end-stream with no detail beyond a generic error wrapper ("Error" or empty
// tail) and zero tokens billed is the shape Cursor's backend emits when the request payload exceeded its
// context window — not when quota ran out (senpi #1009, #1036: same wording, two causes).
const BARE_RE_TAILS = new Set(["error", "", "resource_exhausted", "resource exhausted"]);

/**
 * Size prior for bare resource_exhausted classification: a plan-gated model returns the SAME bare RE
 * shape on a ~20-token prompt that a real payload overflow produces, so the message alone cannot
 * separate "compact and retry" from "this account cannot use this model".
 */
export interface CursorSizeContext {
  estimatedInputTokens?: number;
  contextWindow?: number;
}

const OVERFLOW_MIN_FRACTION = 0.5;

function bareReLooksLikeOverflow(context?: CursorSizeContext): boolean {
  if (!context) return true;
  const { estimatedInputTokens, contextWindow } = context;
  if (estimatedInputTokens === undefined || contextWindow === undefined || contextWindow <= 0) return true;
  return estimatedInputTokens >= OVERFLOW_MIN_FRACTION * contextWindow;
}

/**
 * True when a transport error is the bare 0-token resource_exhausted overflow shape
 * (not quota/rate) that should surface for Codex compact or remint on later hits.
 */
export function isCursorOverflowRemintCandidate(err: unknown, sizeContext?: CursorSizeContext): boolean {
  const message = errorMessage(err);
  if (!message) return false;
  const lower = message.toLowerCase();
  if (!isCursorZeroTokenResourceExhausted(lower)) return false;
  return classifyCursorError(message, sizeContext) === "Cursor context limit exceeded";
}

export function isCursorZeroTokenResourceExhausted(lowerMessage: string): boolean {
  if (!lowerMessage.includes("resource_exhausted") && !lowerMessage.includes("resource exhausted")) return false;
  // Any explicit quota/rate cue wins: this is a real 429.
  if (QUOTA_RATE_CUES.some(cue => lowerMessage.includes(cue))) return false;
  // An explicit size phrase also wins (already handled by the existing classifier).
  if (isCursorRequestTooLargeDetail(lowerMessage)) return false;
  // Extract the tail after the resource_exhausted marker. If it names a specific
  // non-quota, non-size cause, this is NOT bare overflow.
  const idx = Math.max(
    lowerMessage.indexOf("resource_exhausted"),
    lowerMessage.indexOf("resource exhausted"),
  );
  const tail = lowerMessage.slice(idx + "resource_exhausted".length).trim().replace(/^[:\s]+/, "").trim();
  if (!BARE_RE_TAILS.has(tail)) return false;
  return true;
}

const REQUEST_TOO_LARGE_PATTERNS: (string | RegExp)[] = [
  "tool catalog too large",
  "tool registration too large",
  "too many tools",
  "message too large",
  "payload too large",
  "request too large",
  // Size cue required somewhere: a bare "request exceeds ... limit" (concurrency/quota
  // shape) must NOT match, but "request body/size exceeds ... limit" and
  // "request exceeds maximum allowed size" are deterministic overflow (WP3 r1/r2).
  /request exceeds .*size/,
  /request (?:body|size) exceeds .*(?:size|limit)/,
  "maximum allowed size",
];

/** True when a resource_exhausted detail names a request-size overflow rather than quota. */
export function isCursorRequestTooLargeDetail(lowerMessage: string): boolean {
  if (QUOTA_RATE_CUES.some(cue => lowerMessage.includes(cue))) return false;
  return REQUEST_TOO_LARGE_PATTERNS.some(pattern =>
    typeof pattern === "string" ? lowerMessage.includes(pattern) : pattern.test(lowerMessage),
  );
}

/** Classify a Cursor transport/Connect/gRPC error message into an actionable category. */
export function classifyCursorError(message: string, sizeContext?: CursorSizeContext): string {
  const lower = message.toLowerCase();

  if (isCursorBenignCancelError(message)) return "Cursor stream suspended";

  if (
    lower.includes("error_conversation_too_long") ||
    lower.includes("error_max_tokens") ||
    lower.includes("context limit exceeded")
  ) return "Cursor context limit exceeded";

  if (
    lower.includes("resource_exhausted") ||
    lower.includes("resource exhausted")
  ) {
    // gRPC RESOURCE_EXHAUSTED is quota/rate exhaustion unless the detail names a request-size overflow
    // (tool catalog/registration).
    if (isCursorRequestTooLargeDetail(lower)) return "Cursor resource limit exceeded";
    // A bare resource_exhausted with no quota cue and no size phrase is payload overflow, not rate
    // limiting.
    if (isCursorZeroTokenResourceExhausted(lower)) {
      return bareReLooksLikeOverflow(sizeContext) ? "Cursor context limit exceeded" : "Cursor rate limit exceeded";
    }
    return "Cursor rate limit exceeded";
  }

  if (
    lower.includes("rate limit") ||
    lower.includes("rate-limit") ||
    lower.includes("too many requests") ||
    lower.includes("throttling") ||
    lower.includes("usage_limit") ||
    lower.includes("usage_pricing_required") ||
    lower.includes("error_rate_limited") ||
    lower.includes("failed with http 429")
  ) return "Cursor rate limit exceeded";

  if (
    lower.includes("unauthenticated") ||
    lower.includes("unauthorized") ||
    lower.includes("permission_denied") ||
    lower.includes("permission denied") ||
    lower.includes("forbidden") ||
    lower.includes("invalid token") ||
    lower.includes("expired token") ||
    lower.includes("authentication") ||
    lower.includes("access denied") ||
    lower.includes("error_bad_api_key") ||
    lower.includes("error_bad_user_api_key") ||
    lower.includes("error_auth_token_expired") ||
    lower.includes("error_account_closed") ||
    lower.includes("failed with http 401") ||
    lower.includes("failed with http 403")
  ) return "Cursor authentication failed";

  // gRPC FAILED_PRECONDITION is deterministic and non-retryable (unlike UNAVAILABLE): the backend
  // rejected the call because account/plan or policy-consent state does not allow it — seen live when a
  // plan-gated model (e.g. claude-fable-5) runs on a plan without it.
  if (lower.includes("failed_precondition") || lower.includes("failed precondition")) {
    return "Cursor invalid request";
  }

  if (
    lower.includes("unavailable") ||
    lower.includes("overloaded") ||
    lower.includes("temporarily") ||
    lower.includes("server is busy") ||
    lower.includes("failed with http 502") ||
    lower.includes("failed with http 503")
  ) return "Cursor server overloaded";

  if (
    lower.includes("invalid") ||
    lower.includes("not found") ||
    lower.includes("unsupported") ||
    lower.includes("malformed") ||
    lower.includes("unimplemented") ||
    lower.includes("error_outdated_client") ||
    lower.includes("error_bad_model_name") ||
    lower.includes("error_model_no_longer_supported") ||
    lower.includes("error_max_mode_required") ||
    lower.includes("failed with http 400") ||
    lower.includes("failed with http 404")
  ) return "Cursor invalid request";

  if (
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("etimedout") ||
    lower.includes("deadline") ||
    lower.includes("failed with http 408") ||
    lower.includes("failed with http 504")
  ) return "Cursor request timed out";

  if (
    lower.includes("econnreset") ||
    lower.includes("econnrefused") ||
    lower.includes("goaway") ||
    lower.includes("nghttp2") ||
    lower.includes("socket hang up") ||
    lower.includes("connection reset")
  ) return "Cursor connection failed";

  return "Cursor upstream error";
}

/**
 * Produce a user-facing, secret-safe Cursor error message with an actionable category prefix.
 * Mirrors `safeKiroErrorMessage` / `safeKiroHttpErrorMessage` in kiro-errors.ts.
 */
export function safeCursorErrorMessage(rawMessage: string, sizeContext?: CursorSizeContext): string {
  const prefix = classifyCursorError(rawMessage, sizeContext);
  const detail = sanitize(rawMessage)
    .replace(/resource[_ ]exhausted/gi, "resource limit exceeded")
    .slice(0, 500);
  return detail ? `${prefix}: ${detail}` : prefix;
}
