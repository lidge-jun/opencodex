/**
 * Mid-stream failure classifier and recovery policy for the Antigravity ACP adapter.
 *
 * Ported from GOAT2 (`antigravity_recovery.rs`) while preserving OpenCodex's strict
 * fixed-text error boundary: raw child-authored error strings and stderr text never
 * escape this module. Only structured failure kinds, boolean recovery actions, and
 * strictly validated RFC 3339 reset timestamps are surfaced.
 */

const MAX_SCAN_BYTES = 16 * 1024;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_NODES = 64;
const MAX_TIMESTAMP_LEN = 64;
const MAX_RETIRED_SESSIONS = 256;

/** Bounded FIFO registry of poisoned Antigravity session IDs that must not be resumed. */
export class RetiredSessions {
  private readonly order: string[] = [];
  private readonly ids = new Set<string>();

  /** Mark `sessionId` as retired so the next turn opens `session/new` instead of `session/resume`. */
  retire(sessionId: string): void {
    const id = sessionId.trim();
    if (!id || this.ids.has(id)) return;
    while (this.order.length >= MAX_RETIRED_SESSIONS) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    this.order.push(id);
    this.ids.add(id);
  }

  /** True if `sessionId` was retired because of an unrecoverable session-history error. */
  isRetired(sessionId: string): boolean {
    const id = sessionId.trim();
    return id.length > 0 && this.ids.has(id);
  }

  clear(): void {
    this.order.length = 0;
    this.ids.clear();
  }

  get size(): number {
    return this.ids.size;
  }
}

export const retiredAgySessions = new RetiredSessions();

export function retireAgySession(sessionId: string): void {
  retiredAgySessions.retire(sessionId);
}

export function isAgySessionRetired(sessionId: string): boolean {
  return retiredAgySessions.isRetired(sessionId);
}

export function clearRetiredSessionsForTests(): void {
  retiredAgySessions.clear();
}

export type AgyMidTurnFailureKind =
  | "overloaded"
  | "transient_transport_drop"
  | "quota_exhausted"
  | "corrupted_thinking_signature";

export interface AgyRecoveryPlan {
  kind: AgyMidTurnFailureKind;
  /** Whether the ACP child process must be dropped/restarted rather than kept live. */
  restartProcess: boolean;
  /** Whether the active sessionId must be retired so the next turn opens `session/new`. */
  retireSession: boolean;
  /** Strictly validated RFC 3339 reset timestamp when `kind === "quota_exhausted"`. */
  resetAt?: string;
}

export type AgyStderrDirective = "ignore" | "fail" | "fail_and_retire";

const SIGNATURE_MARKERS = [
  "thought_signature",
  "thought signature",
  "thoughtsignature",
  "thinking_signature",
  "thinking signature",
  "thinkingsignature",
] as const;

const SIGNATURE_FAILURE_CONTEXT = [
  "invalid",
  "corrupt",
  "mismatch",
  "missing",
  "malformed",
  "failed",
  "rejected",
  "bad",
  "error",
  "expired",
  "unexpected",
  "cannot verify",
  "verification",
] as const;

/**
 * Tighter failure-context phrases for stderr lines, where generic log-level prefixes
 * (`ERROR:`, `failed`) must not retire a healthy session merely for mentioning a signature field.
 */
const STDERR_SIGNATURE_CORRUPTION_CONTEXT = [
  "invalid",
  "corrupt",
  "mismatch",
  "missing",
  "malformed",
  "rejected",
  "bad",
  "expired",
  "unexpected",
  "cannot verify",
  "verification failed",
  "failed to verify",
  "failed to validate",
] as const;

const QUOTA_MARKERS = [
  "resource_exhausted",
  "quota_exhausted",
  "quota exhausted",
  "quota exceeded",
  "model quota",
  "too many requests",
  "rate_limit_exceeded",
  "ratelimitexceeded",
  "quotaresettimestamp",
  "quota_reset_timestamp",
] as const;

const HTTP_429_MARKERS = [
  "http 429",
  "http/1.1 429",
  "http/2 429",
  "status 429",
  "status: 429",
  "status=429",
  "statuscode 429",
  "statuscode: 429",
  "status_code 429",
  "status_code: 429",
  "code 429",
  "code: 429",
  "code=429",
  "error 429",
  "429 too many",
  "429 resource_exhausted",
] as const;

const TRANSPORT_DROP_MARKERS = [
  "rst_stream",
  "stream closed",
  "stream reset",
  "stream terminated",
  "transport closing",
  "transport is closing",
  "connection reset",
  "connection dropped",
  "broken pipe",
  "unexpected eof",
  "early eof",
  "eof while reading",
  "h2 protocol error",
  "http2 error",
  "grpc unavailable",
  "status::unavailable",
  "channel closed",
  "error reading a body from connection",
  "stream ended unexpectedly",
] as const;

const STDERR_ERROR_PREFIXES = [
  "error:",
  "[error]",
  "fatal:",
  "[fatal]",
  "panic:",
  "thread '",
  "unhandled",
  "rpc error",
  "agent run failed",
  "stream failed",
  "transport failed",
] as const;

const TIMESTAMP_KEYS = [
  "quotaResetTimeStamp",
  "quota_reset_timestamp",
  "quotaResetAt",
  "resetAt",
  "reset_at",
] as const;

const TIMESTAMP_KEYS_LOWER = [
  "quotaresettimestamp",
  "quota_reset_timestamp",
  "quotaresetat",
  "resetat",
  "reset_at",
] as const;

function boundedSlice(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function isSignInRequiredError(error: { code?: unknown; message?: unknown; signInRequired?: boolean }): boolean {
  if (error.signInRequired === true || error.code === -32000) return true;
  if (typeof error.message !== "string") return false;
  if (error.code === -32603 && error.message.startsWith("No browser is available here")) return true;
  const lower = boundedSlice(error.message, MAX_SCAN_BYTES).toLowerCase();
  return lower.includes("authentication required")
    || lower.includes("sign in required")
    || lower.includes("not signed in")
    || lower.includes("login required");
}

function isCorruptedThinkingSignature(lower: string, strictStderr = false): boolean {
  const contexts = strictStderr ? STDERR_SIGNATURE_CORRUPTION_CONTEXT : SIGNATURE_FAILURE_CONTEXT;
  if (
    SIGNATURE_MARKERS.some(marker => lower.includes(marker))
    && contexts.some(ctx => lower.includes(ctx))
  ) {
    return true;
  }
  return (lower.includes("corrupted signature") || lower.includes("signature mismatch"))
    && (lower.includes("thought")
      || lower.includes("thinking")
      || lower.includes("conversation")
      || lower.includes("history"));
}

function isQuotaExhausted(lower: string): boolean {
  if (QUOTA_MARKERS.some(marker => lower.includes(marker))) return true;
  if (HTTP_429_MARKERS.some(marker => lower.includes(marker))) return true;
  return lower.includes("rate limit")
    && (lower.includes("exceed") || lower.includes("reach") || lower.includes("exhaust") || lower.includes("retry"));
}

function isTransientTransportDrop(lower: string, includeGoaway: boolean): boolean {
  return TRANSPORT_DROP_MARKERS.some(marker => lower.includes(marker))
    || (includeGoaway && lower.includes("goaway"));
}

function isGlogSeverityPrefix(trimmed: string, severities: string): boolean {
  if (trimmed.length < 6) return false;
  if (!severities.includes(trimmed[0]!)) return false;
  for (let i = 1; i < 5; i++) {
    const c = trimmed.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return trimmed[5] === " ";
}

function isErrorSeverityStderrLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (isGlogSeverityPrefix(trimmed, "IWD")) return false;
  if (isGlogSeverityPrefix(trimmed, "EF")) return true;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("info:")
    || lower.startsWith("info ")
    || lower.startsWith("[info]")
    || lower.startsWith("debug:")
    || lower.startsWith("debug ")
    || lower.startsWith("[debug]")
    || lower.startsWith("warn:")
    || lower.startsWith("warning:")
    || lower.startsWith("[warn]")
  ) {
    return false;
  }
  return STDERR_ERROR_PREFIXES.some(marker => lower.includes(marker));
}

function collectJsonStrings(value: unknown, depth: number, budget: { remaining: number }, out: string[]): void {
  if (depth > MAX_JSON_DEPTH || budget.remaining <= 0) return;
  budget.remaining--;
  if (typeof value === "string") {
    if (value.trim().length > 0) out.push(boundedSlice(value, 1024));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (budget.remaining <= 0) break;
      collectJsonStrings(item, depth + 1, budget, out);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      if (budget.remaining <= 0) break;
      collectJsonStrings(entry, depth + 1, budget, out);
    }
  }
}

function extractTimestampFromText(text: string): string | undefined {
  const bounded = boundedSlice(text, MAX_SCAN_BYTES);
  const lower = bounded.toLowerCase();
  for (const key of TIMESTAMP_KEYS_LOWER) {
    let searchFrom = 0;
    while (searchFrom < lower.length) {
      const pos = lower.indexOf(key, searchFrom);
      if (pos < 0) break;
      let cursor = pos + key.length;
      while (cursor < bounded.length && " :=\"'".includes(bounded[cursor]!)) cursor++;
      let end = cursor;
      while (end < bounded.length && !/[\s"',})\]]/.test(bounded[end]!)) end++;
      const candidate = validatedResetTimestamp(bounded.slice(cursor, end).trim());
      if (candidate) return candidate;
      searchFrom = Math.max(pos + key.length, end);
    }
  }
  return undefined;
}

function extractTimestampFromJson(value: unknown, depth: number, budget: { remaining: number }): string | undefined {
  if (depth > MAX_JSON_DEPTH || budget.remaining <= 0) return undefined;
  budget.remaining--;
  if (typeof value === "string") return extractTimestampFromText(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractTimestampFromJson(item, depth + 1, budget);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of TIMESTAMP_KEYS) {
      const candidate = record[key];
      if (typeof candidate === "string") {
        const valid = validatedResetTimestamp(candidate.trim());
        if (valid) return valid;
      }
    }
    for (const entry of Object.values(record)) {
      const found = extractTimestampFromJson(entry, depth + 1, budget);
      if (found) return found;
    }
  }
  return undefined;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1: case 3: case 5: case 7: case 8: case 10: case 12: return 31;
    case 4: case 6: case 9: case 11: return 30;
    case 2: {
      const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      return leap ? 29 : 28;
    }
    default: return 0;
  }
}

function parseAsciiDigits(s: string, start: number, end: number): number | undefined {
  if (end > s.length) return undefined;
  let value = 0;
  for (let i = start; i < end; i++) {
    const code = s.charCodeAt(i);
    if (code < 48 || code > 57) return undefined;
    value = value * 10 + (code - 48);
  }
  return value;
}

/** Strict zero-dependency RFC 3339 timestamp validator (`YYYY-MM-DDTHH:MM:SS(.frac)?(Z|[+-]HH:MM)`). */
export function isValidRfc3339Timestamp(value: string): boolean {
  if (value.length < 20 || value.length > 40) return false;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  const year = parseAsciiDigits(value, 0, 4);
  const month = parseAsciiDigits(value, 5, 7);
  const day = parseAsciiDigits(value, 8, 10);
  const hour = parseAsciiDigits(value, 11, 13);
  const minute = parseAsciiDigits(value, 14, 16);
  const second = parseAsciiDigits(value, 17, 19);
  if (
    year === undefined || month === undefined || day === undefined
    || hour === undefined || minute === undefined || second === undefined
  ) return false;
  if (
    value[4] !== "-"
    || value[7] !== "-"
    || (value[10] !== "T" && value[10] !== "t")
    || value[13] !== ":"
    || value[16] !== ":"
  ) return false;
  if (
    year < 1970 || year > 9999
    || month < 1 || month > 12
    || day < 1 || day > daysInMonth(year, month)
    || hour > 23 || minute > 59 || second > 60
  ) return false;
  let idx = 19;
  if (value[idx] === ".") {
    idx++;
    const fracStart = idx;
    while (idx < value.length && value.charCodeAt(idx) >= 48 && value.charCodeAt(idx) <= 57) idx++;
    if (idx === fracStart) return false;
  }
  const tz = value[idx];
  if (tz === "Z" || tz === "z") return idx + 1 === value.length;
  if (tz === "+" || tz === "-") {
    if (idx + 6 !== value.length || value[idx + 3] !== ":") return false;
    const oh = parseAsciiDigits(value, idx + 1, idx + 3);
    const om = parseAsciiDigits(value, idx + 4, idx + 6);
    return oh !== undefined && om !== undefined && oh <= 23 && om <= 59;
  }
  return false;
}

function validatedResetTimestamp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, MAX_TIMESTAMP_LEN).trim();
  return isValidRfc3339Timestamp(cleaned) ? cleaned : undefined;
}

/** Classify a JSON-RPC error from `agy acp` into a fixed-text recovery plan. */
export function classifyAgyPromptError(
  error: { code?: unknown; message?: unknown; data?: unknown; signInRequired?: boolean },
): AgyRecoveryPlan | undefined {
  if (isSignInRequiredError(error)) return undefined;
  const message = typeof error.message === "string" ? boundedSlice(error.message, MAX_SCAN_BYTES) : "";
  const dataStrings: string[] = [];
  if (error.data !== undefined) {
    collectJsonStrings(error.data, 0, { remaining: MAX_JSON_NODES }, dataStrings);
  }
  const combined = dataStrings.length > 0
    ? `${message} ${boundedSlice(dataStrings.join(" "), MAX_SCAN_BYTES)}`
    : message;
  const lower = combined.toLowerCase();
  if (!lower.trim()) return undefined;

  if (isCorruptedThinkingSignature(lower)) {
    return { kind: "corrupted_thinking_signature", restartProcess: true, retireSession: true };
  }

  if (isQuotaExhausted(lower)) {
    const resetAt = (error.data !== undefined ? extractTimestampFromJson(error.data, 0, { remaining: MAX_JSON_NODES }) : undefined)
      ?? (message ? extractTimestampFromText(message) : undefined)
      ?? dataStrings.reduce<string | undefined>((found, item) => found ?? extractTimestampFromText(item), undefined);
    return {
      kind: "quota_exhausted",
      restartProcess: false,
      retireSession: false,
      ...(resetAt ? { resetAt } : {}),
    };
  }

  if (/\b503 (?:service unavailable|server overloaded)\b/i.test(message)) {
    return { kind: "overloaded", restartProcess: true, retireSession: false };
  }
  if (isTransientTransportDrop(lower, true)) {
    return { kind: "transient_transport_drop", restartProcess: true, retireSession: false };
  }

  return undefined;
}

/** True when `text` reports a corrupted/mismatched thinking or thought signature error. */
export function isCorruptedThinkingSignatureText(text: string): boolean {
  return isCorruptedThinkingSignature(boundedSlice(text, MAX_SCAN_BYTES).toLowerCase(), true);
}

/**
 * Classify a single `agy acp` stderr line into an actionable recovery directive.
 * Only error/fatal lines can fail a live process; quota lines are intentionally ignored
 * on stderr so `session/prompt` settles them cleanly as HTTP 429.
 */
export function classifyAgyStderrLine(line: string): AgyStderrDirective {
  const bounded = boundedSlice(line, MAX_SCAN_BYTES);
  if (!bounded.trim() || !isErrorSeverityStderrLine(bounded)) return "ignore";
  const lower = bounded.toLowerCase();
  if (isCorruptedThinkingSignature(lower, true)) return "fail_and_retire";
  if (isQuotaExhausted(lower)) return "ignore";
  if (isTransientTransportDrop(lower, false)) return "fail";
  return "ignore";
}
