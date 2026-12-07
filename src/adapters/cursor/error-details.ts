import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import { cursorPolicyErrorExplanation } from "./policy-error";

const MAX_VALUE_CHARS = 16_384;
const MAX_FIELDS = 128;
const MAX_GRPC_MESSAGE_CHARS = 512;

export type CursorErrorDetailCategory =
  | "auth"
  | "rate_limit"
  | "context_limit"
  | "client"
  | "timeout"
  | "overload"
  | "network";

export interface CursorErrorDetailInfo {
  readonly code: number;
  readonly name: string;
  readonly category: CursorErrorDetailCategory;
  /** Code-owned explanation with canonical classification cues; never forwards untrusted text. */
  readonly summary: string;
}

/**
 * Complete read-only mapping of Cursor's `aiserver.v1.ErrorDetails.Error` enum
 * (verified against Cursor 3.31.15 `cursor-always-local/dist/main.js`).
 * `ERROR_MODEL_BLOCKED` (58) stays exclusively owned by `policy-error.ts` so its
 * narrow Fable 5 policy gate and malformed-payload fallback invariants remain exact.
 * Every summary is code-owned so untrusted upstream markdown, URLs, or secrets in
 * `CustomErrorDetails` are never forwarded to clients or logs.
 */
const CURSOR_ERROR_DETAILS_MAP: Readonly<Record<number, Omit<CursorErrorDetailInfo, "code">>> = {
  1: { name: "ERROR_BAD_API_KEY", category: "auth", summary: "invalid API key (unauthenticated)" },
  2: { name: "ERROR_NOT_LOGGED_IN", category: "auth", summary: "not logged in (unauthenticated)" },
  3: { name: "ERROR_INVALID_AUTH_ID", category: "auth", summary: "invalid auth identity (unauthenticated)" },
  4: { name: "ERROR_NOT_HIGH_ENOUGH_PERMISSIONS", category: "auth", summary: "insufficient permissions (permission_denied)" },
  5: { name: "ERROR_BAD_MODEL_NAME", category: "client", summary: "invalid or unsupported model name" },
  6: { name: "ERROR_USER_NOT_FOUND", category: "auth", summary: "Cursor account not found (unauthenticated)" },
  7: { name: "ERROR_FREE_USER_RATE_LIMIT_EXCEEDED", category: "rate_limit", summary: "free tier rate limit exceeded" },
  8: { name: "ERROR_PRO_USER_RATE_LIMIT_EXCEEDED", category: "rate_limit", summary: "pro tier rate limit exceeded" },
  9: { name: "ERROR_FREE_USER_USAGE_LIMIT", category: "rate_limit", summary: "free tier usage quota limit exceeded" },
  10: { name: "ERROR_PRO_USER_USAGE_LIMIT", category: "rate_limit", summary: "pro tier usage quota limit exceeded" },
  11: { name: "ERROR_AUTH_TOKEN_NOT_FOUND", category: "auth", summary: "auth token not found (unauthenticated)" },
  12: { name: "ERROR_AUTH_TOKEN_EXPIRED", category: "auth", summary: "expired token (unauthenticated)" },
  14: { name: "ERROR_OPENAI_RATE_LIMIT_EXCEEDED", category: "rate_limit", summary: "upstream OpenAI rate limit exceeded" },
  18: { name: "ERROR_AGENT_REQUIRES_LOGIN", category: "auth", summary: "agent requires login (unauthenticated)" },
  20: { name: "ERROR_MAX_TOKENS", category: "context_limit", summary: "context limit exceeded (max tokens)" },
  22: { name: "ERROR_GENERIC_RATE_LIMIT_EXCEEDED", category: "rate_limit", summary: "rate limit exceeded" },
  23: { name: "ERROR_PRO_USER_ONLY", category: "client", summary: "model requires a Pro plan (failed_precondition)" },
  25: { name: "ERROR_TIMEOUT", category: "timeout", summary: "upstream request timed out" },
  28: { name: "ERROR_GPT_4_VISION_PREVIEW_RATE_LIMIT", category: "rate_limit", summary: "vision rate limit exceeded" },
  30: { name: "ERROR_OUTDATED_CLIENT", category: "client", summary: "client version is outdated (failed_precondition)" },
  31: { name: "ERROR_CLAUDE_IMAGE_TOO_LARGE", category: "client", summary: "image attachment too large (invalid_argument)" },
  33: { name: "ERROR_FILE_NOT_FOUND", category: "client", summary: "file not found" },
  34: { name: "ERROR_API_KEY_RATE_LIMIT", category: "rate_limit", summary: "API key rate limit exceeded" },
  36: { name: "ERROR_BAD_REQUEST", category: "client", summary: "invalid request" },
  38: { name: "ERROR_UNAUTHORIZED", category: "auth", summary: "unauthorized" },
  39: { name: "ERROR_NOT_FOUND", category: "client", summary: "resource not found" },
  40: { name: "ERROR_DEPRECATED", category: "client", summary: "deprecated model or endpoint (failed_precondition)" },
  41: { name: "ERROR_RESOURCE_EXHAUSTED", category: "rate_limit", summary: "quota resource exhausted (rate limit)" },
  42: { name: "ERROR_BAD_USER_API_KEY", category: "auth", summary: "invalid user API key (unauthenticated)" },
  43: { name: "ERROR_CONVERSATION_TOO_LONG", category: "context_limit", summary: "conversation too long (context limit exceeded)" },
  44: { name: "ERROR_USAGE_PRICING_REQUIRED", category: "rate_limit", summary: "usage-based pricing quota required (rate limit)" },
  45: { name: "ERROR_USAGE_PRICING_REQUIRED_CHANGEABLE", category: "rate_limit", summary: "usage-based pricing quota required (rate limit)" },
  50: { name: "ERROR_RATE_LIMITED", category: "rate_limit", summary: "rate limit exceeded" },
  51: { name: "ERROR_RATE_LIMITED_CHANGEABLE", category: "rate_limit", summary: "rate limit exceeded" },
  53: { name: "ERROR_HOOKS_BLOCKED", category: "client", summary: "blocked by policy hooks (failed_precondition)" },
  54: { name: "ERROR_SUSPICIOUS_USAGE_BLOCKED", category: "client", summary: "blocked for suspicious usage (failed_precondition)" },
  55: { name: "ERROR_EXTENSION_HOST_TIMEOUT", category: "timeout", summary: "extension host timed out" },
  56: { name: "ERROR_NETWORK_ERROR", category: "network", summary: "upstream network connection reset (econnreset)" },
  60: { name: "ERROR_MAX_MODE_REQUIRED", category: "client", summary: "model requires Max Mode (failed_precondition)" },
  61: { name: "ERROR_MODEL_NO_LONGER_SUPPORTED", category: "client", summary: "model is no longer supported (failed_precondition)" },
  63: { name: "ERROR_SLOW_POOL", category: "overload", summary: "server is busy in slow pool (unavailable)" },
  64: { name: "ERROR_UNSUPPORTED_REGION", category: "client", summary: "unsupported region (failed_precondition)" },
  65: { name: "ERROR_ACCOUNT_CLOSED", category: "auth", summary: "account closed (permission_denied)" },
  66: { name: "ERROR_TENANT_RESTRICTION_VIOLATION", category: "client", summary: "tenant restriction violation (failed_precondition)" },
};

const ALLOWED_CONNECT_CODES_BY_CATEGORY: Readonly<Record<CursorErrorDetailCategory, ReadonlySet<string>>> = {
  auth: new Set(["unauthenticated", "permission_denied", "unknown", "internal"]),
  rate_limit: new Set(["resource_exhausted", "failed_precondition", "unknown", "internal"]),
  context_limit: new Set(["resource_exhausted", "invalid_argument", "failed_precondition", "unknown", "internal"]),
  client: new Set(["failed_precondition", "invalid_argument", "not_found", "unknown", "internal"]),
  timeout: new Set(["deadline_exceeded", "unavailable", "unknown", "internal"]),
  overload: new Set(["unavailable", "resource_exhausted", "unknown", "internal"]),
  network: new Set(["unavailable", "aborted", "unknown", "internal"]),
};

const GRPC_STATUS_CODE_NAMES: Readonly<Record<string, string>> = {
  "1": "canceled",
  "2": "unknown",
  "3": "invalid_argument",
  "4": "deadline_exceeded",
  "5": "not_found",
  "6": "already_exists",
  "7": "permission_denied",
  "8": "resource_exhausted",
  "9": "failed_precondition",
  "10": "aborted",
  "11": "out_of_range",
  "12": "unimplemented",
  "13": "internal",
  "14": "unavailable",
  "15": "data_loss",
  "16": "unauthenticated",
};

function validateBoundedProtoMessage(bytes: Uint8Array): boolean {
  const reader = new BinaryReader(bytes);
  let fields = 0;
  while (reader.pos < reader.len) {
    if (++fields > MAX_FIELDS) return false;
    const [, wire] = reader.tag();
    if (wire === WireType.StartGroup || wire === WireType.EndGroup) return false;
    reader.skip(wire);
  }
  return true;
}

function decodeErrorDetailEnum(bytes: Uint8Array): number | undefined {
  const reader = new BinaryReader(bytes);
  let fields = 0;
  let errorCode: number | undefined;
  while (reader.pos < reader.len) {
    if (++fields > MAX_FIELDS) return undefined;
    const [field, wire] = reader.tag();
    if (wire === WireType.StartGroup || wire === WireType.EndGroup) return undefined;
    if (field === 1 && wire === WireType.Varint) {
      if (errorCode !== undefined) return undefined;
      errorCode = reader.uint32();
    } else if (field === 2 && wire === WireType.LengthDelimited) {
      if (!validateBoundedProtoMessage(reader.bytes())) return undefined;
    } else {
      reader.skip(wire);
    }
  }
  return errorCode;
}

/** Extract the structured `aiserver.v1.ErrorDetails` enum from a Connect error object, if present. */
export function decodeCursorErrorDetails(error: unknown, connectCode?: string): CursorErrorDetailInfo | undefined {
  if (!error || typeof error !== "object") return undefined;
  const details = (error as { details?: unknown }).details;
  if (!Array.isArray(details)) return undefined;
  const normalizedCode = connectCode?.trim().toLowerCase() || "unknown";
  for (const entry of details.slice(0, 8)) {
    if (!entry || typeof entry !== "object") continue;
    const { type, value } = entry as { type?: unknown; value?: unknown };
    if (
      type !== "aiserver.v1.ErrorDetails"
      || typeof value !== "string"
      || value.length === 0
      || value.length > MAX_VALUE_CHARS
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
    ) continue;
    try {
      const bytes = Buffer.from(value, "base64");
      if (bytes.toString("base64").replace(/=+$/, "") !== value.replace(/=+$/, "")) continue;
      const code = decodeErrorDetailEnum(bytes);
      if (code === undefined) continue;
      const mapped = CURSOR_ERROR_DETAILS_MAP[code];
      if (!mapped) continue;
      if (!ALLOWED_CONNECT_CODES_BY_CATEGORY[mapped.category].has(normalizedCode)) continue;
      return { code, ...mapped };
    } catch {
      /* Ignore malformed details; fall back to the generic Connect error envelope. */
    }
  }
  return undefined;
}

/**
 * Format a Connect error object (`{ code, message, details }`) using the narrow Fable 5 policy
 * copy first, then structured `aiserver.v1.ErrorDetails`, then the raw Connect message.
 */
export function formatCursorConnectErrorObject(error: {
  code?: string;
  message?: string;
  details?: unknown;
}): Error {
  const code = typeof error.code === "string" && error.code.trim() ? error.code.trim() : "unknown";
  const policyExplanation = cursorPolicyErrorExplanation(error);
  if (policyExplanation) {
    return new Error(`Cursor Connect error ${code}: ${policyExplanation}`);
  }
  const detailInfo = decodeCursorErrorDetails(error, code);
  if (detailInfo) {
    return new Error(`Cursor Connect error ${code}: ${detailInfo.name} (${detailInfo.summary})`);
  }
  const message = typeof error.message === "string" && error.message.length > 0 ? error.message : "Unknown error";
  return new Error(`Cursor Connect error ${code}: ${message}`);
}

/**
 * Parse a unary Connect JSON error body (`{ code, message, details }`) returned on a non-200
 * HTTP/1.1 `RunSSE` or `BidiAppend` response. Returns null when the body is not a Connect error.
 */
export function parseCursorUnaryConnectError(payload: Uint8Array): Error | null {
  if (payload.byteLength === 0) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload)) as {
      code?: unknown;
      message?: unknown;
      details?: unknown;
      error?: { code?: unknown; message?: unknown; details?: unknown };
    };
    const candidate = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
    if (!candidate || typeof candidate !== "object") return null;
    const hasCode = typeof candidate.code === "string" && candidate.code.trim().length > 0;
    const hasDetails = Array.isArray(candidate.details) && candidate.details.length > 0;
    if (!hasCode && !hasDetails) return null;
    return formatCursorConnectErrorObject({
      code: typeof candidate.code === "string" ? candidate.code : undefined,
      message: typeof candidate.message === "string" ? candidate.message : undefined,
      details: candidate.details,
    });
  } catch {
    return null;
  }
}

/** Decode gRPC trailer status + optional percent-encoded `grpc-message` into a classified Error. */
export function formatCursorGrpcTrailerError(
  status: string | string[],
  grpcMessage?: string | string[],
): Error {
  const rawStatus = (Array.isArray(status) ? status[0] : status)?.trim() || "unknown";
  const statusName = GRPC_STATUS_CODE_NAMES[rawStatus] ?? rawStatus;
  const rawMessage = Array.isArray(grpcMessage) ? grpcMessage[0] : grpcMessage;
  if (typeof rawMessage === "string" && rawMessage.trim().length > 0) {
    let decoded = rawMessage.trim();
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      /* Preserve raw trailer text when percent-encoding is malformed. */
    }
    return new Error(`Cursor gRPC error ${statusName}: ${decoded.slice(0, MAX_GRPC_MESSAGE_CHARS)}`);
  }
  return new Error(`Cursor gRPC error ${statusName}`);
}
