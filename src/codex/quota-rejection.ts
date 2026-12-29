import { readBoundedResponseBody } from "../lib/bounded-body";
import { isCodexTerminalAuthCode } from "./quota-refresh-outcome";

const RESET_ELIGIBLE_CODE_VALUES = [
  "usage_limit_exceeded",
  "insufficient_quota",
] as const;

export type CodexResetEligibleExhaustionCode =
  (typeof RESET_ELIGIBLE_CODE_VALUES)[number];

/** Upstream codes that name an ORGANIZATION- or PROJECT-scoped exhaustion. */
const SCOPED_EXHAUSTION_CODE_VALUES = [
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
] as const;

export type CodexScopedExhaustionCode =
  (typeof SCOPED_EXHAUSTION_CODE_VALUES)[number];

export type CodexPreStreamRejectionKind =
  | "reset-eligible-exhaustion"
  | "scoped-quota-exhaustion"
  | "generic-rate-limit"
  | "unverified-billing-or-quota"
  | "transient-server-error"
  | "authentication-error"
  | "permission-error"
  | "other";

export type CodexForbiddenDenial = "workspace" | "entitlement" | "authentication";

export interface CodexPreStreamRejection {
  kind: CodexPreStreamRejectionKind;
  status: number;
  alternateRetryEligible: boolean;
  resetCreditEligible: boolean;
  semanticCode?: CodexResetEligibleExhaustionCode;
  /**
   * The organization- or project-scoped exhaustion code the upstream body named, when it named
   * one. Never accompanied by `semanticCode`: the two sets are disjoint, and only `semanticCode`
   * may authorize a reset credit.
   */
  scopedExhaustionCode?: CodexScopedExhaustionCode;
  /**
   * Structured denial evidence for a 403. Status alone supplies no credential evidence.
   */
  denial?: CodexForbiddenDenial;
}

/** Upstream codes that identify a WORKSPACE denial rather than a bad credential. */
const WORKSPACE_DENIAL_CODES: ReadonlySet<string> = new Set([
  "codex_workspace_access_denied",
  "workspace_access_denied",
]);

const ENTITLEMENT_DENIAL_CODES: ReadonlySet<string> = new Set([
  "codex_entitlement_missing",
  "entitlement_missing",
]);

async function denialFromResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<CodexForbiddenDenial | undefined> {
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true });
    if (!body.displaySafe || body.truncated || !body.text.trim()) return undefined;
    if (isUnsafeJsonDocument(body.text)) return undefined;
    const payload = JSON.parse(body.text) as unknown;
    const code = structuredDenialCode(payload);
    if (code === undefined) return undefined;
    if (WORKSPACE_DENIAL_CODES.has(code)) return "workspace";
    if (ENTITLEMENT_DENIAL_CODES.has(code)) return "entitlement";
    return isCodexTerminalAuthCode(code) ? "authentication" : undefined;
  } catch {
    return undefined;
  }
}

function ownStringField(container: Record<string, unknown>, field: string): string | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(container, field);
  return descriptor && "value" in descriptor && typeof descriptor.value === "string"
    ? descriptor.value
    : undefined;
}

/** Require a consistent own-property code across the supported envelopes. */
function structuredDenialCode(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  let code = ownStringField(record, "code");
  for (const field of ["error", "detail"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(record, field);
    if (!descriptor || !("value" in descriptor)) continue;
    const nested = descriptor.value;
    if (nested === null || typeof nested !== "object" || Array.isArray(nested)) continue;
    const nestedCode = ownStringField(nested as Record<string, unknown>, "code");
    if (nestedCode === undefined) continue;
    if (code !== undefined && code !== nestedCode) return undefined;
    code = nestedCode;
  }
  return code;
}

const RESET_ELIGIBLE_CODES: ReadonlySet<string> = new Set(RESET_ELIGIBLE_CODE_VALUES);
const SCOPED_EXHAUSTION_CODES: ReadonlySet<string> = new Set(SCOPED_EXHAUSTION_CODE_VALUES);
const ACCOUNT_EXHAUSTION_CODES: ReadonlySet<string> = new Set(["usage_limit_reached", "usage_limit_exceeded"]);
const USAGE_LIMIT_CODES: ReadonlySet<string> = new Set([
  ...RESET_ELIGIBLE_CODES, ...SCOPED_EXHAUSTION_CODES, ...ACCOUNT_EXHAUSTION_CODES,
]);

export function containsCodexResponseOutput(record: Record<string, unknown>): boolean {
  return ["output", "response", "tool_calls", "choices"].some(key => Object.hasOwn(record, key));
}

const TRANSIENT_SERVER_STATUSES = new Set([500, 502, 503, 504, 520, 521, 522]);
const JSON_NUMBER_PATTERN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function rejection(
  status: number,
  kind: CodexPreStreamRejectionKind,
  options: {
    alternateRetryEligible?: boolean;
    semanticCode?: CodexResetEligibleExhaustionCode;
    scopedExhaustionCode?: CodexScopedExhaustionCode;
  } = {},
): CodexPreStreamRejection {
  return {
    kind,
    status,
    alternateRetryEligible: options.alternateRetryEligible === true,
    resetCreditEligible: options.semanticCode !== undefined,
    ...(options.semanticCode ? { semanticCode: options.semanticCode } : {}),
    ...(options.scopedExhaustionCode ? { scopedExhaustionCode: options.scopedExhaustionCode } : {}),
  };
}

function hasOwnField(container: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(container, field);
}

type JsonScanResult = {
  next: number;
  duplicate: boolean;
};

function skipJsonWhitespace(text: string, index: number): number {
  while (index < text.length && /[\t\n\r ]/.test(text[index] ?? "")) index += 1;
  return index;
}

function scanJsonStringEnd(text: string, index: number): number {
  if (text[index] !== '"') throw new SyntaxError("expected JSON string");
  for (let cursor = index + 1; cursor < text.length; cursor += 1) {
    const char = text[cursor];
    if (char === '"') return cursor + 1;
    if (char === "\\") cursor += 1;
  }
  throw new SyntaxError("unterminated JSON string");
}

function scanJsonValue(text: string, index: number): JsonScanResult {
  const start = skipJsonWhitespace(text, index);
  if (text[start] === "{") return scanJsonObject(text, start);
  if (text[start] === "[") return scanJsonArray(text, start);
  if (text[start] === '"') return { next: scanJsonStringEnd(text, start), duplicate: false };

  for (const literal of ["true", "false", "null"]) {
    if (text.startsWith(literal, start)) {
      return { next: start + literal.length, duplicate: false };
    }
  }
  JSON_NUMBER_PATTERN.lastIndex = start;
  const number = JSON_NUMBER_PATTERN.exec(text);
  if (!number) throw new SyntaxError("expected JSON value");
  return { next: start + number[0].length, duplicate: false };
}

function scanJsonObject(text: string, index: number): JsonScanResult {
  const keys = new Set<string>();
  let duplicate = false;
  let cursor = skipJsonWhitespace(text, index + 1);
  if (text[cursor] === "}") return { next: cursor + 1, duplicate: false };

  while (cursor < text.length) {
    const keyEnd = scanJsonStringEnd(text, cursor);
    const key = JSON.parse(text.slice(cursor, keyEnd)) as unknown;
    if (typeof key !== "string") throw new SyntaxError("invalid JSON object key");
    if (keys.has(key)) duplicate = true;
    keys.add(key);

    cursor = skipJsonWhitespace(text, keyEnd);
    if (text[cursor] !== ":") throw new SyntaxError("expected JSON object colon");
    const value = scanJsonValue(text, cursor + 1);
    duplicate ||= value.duplicate;
    cursor = skipJsonWhitespace(text, value.next);
    if (text[cursor] === "}") return { next: cursor + 1, duplicate };
    if (text[cursor] !== ",") throw new SyntaxError("expected JSON object separator");
    cursor = skipJsonWhitespace(text, cursor + 1);
  }
  throw new SyntaxError("unterminated JSON object");
}

function scanJsonArray(text: string, index: number): JsonScanResult {
  let duplicate = false;
  let cursor = skipJsonWhitespace(text, index + 1);
  if (text[cursor] === "]") return { next: cursor + 1, duplicate: false };

  while (cursor < text.length) {
    const value = scanJsonValue(text, cursor);
    duplicate ||= value.duplicate;
    cursor = skipJsonWhitespace(text, value.next);
    if (text[cursor] === "]") return { next: cursor + 1, duplicate };
    if (text[cursor] !== ",") throw new SyntaxError("expected JSON array separator");
    cursor = skipJsonWhitespace(text, cursor + 1);
  }
  throw new SyntaxError("unterminated JSON array");
}

function isUnsafeJsonDocument(text: string): boolean {
  try {
    const result = scanJsonValue(text, 0);
    return result.duplicate || skipJsonWhitespace(text, result.next) !== text.length;
  } catch {
    // Scanner disagreement is untrusted input, just like JSON.parse failure.
    return true;
  }
}

/**
 * Read the one exact, unambiguous code a container declares, and only if it is in `allowed`.
 *
 * Generic over the allowed set so the reset-eligible and organization-scoped classifications
 * share one parser. They must: the strictness here -- a `code`/`type` pair that disagrees is
 * rejected rather than resolved, and no trimming or case folding is applied -- is what keeps a
 * near-miss from being read as an exact upstream code, and a second hand-written copy would
 * drift away from that.
 */
function exactAllowedCode(
  container: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | undefined {
  const hasCode = hasOwnField(container, "code");
  const hasType = hasOwnField(container, "type");
  if (!hasCode && !hasType) return undefined;

  const code = hasCode ? container.code : undefined;
  const type = hasType ? container.type : undefined;
  if ((hasCode && typeof code !== "string") || (hasType && typeof type !== "string")) {
    return undefined;
  }
  if (hasCode && hasType && code !== type) return undefined;

  const value = hasCode ? code : type;
  if (typeof value !== "string") return undefined;
  return allowed.has(value) ? value : undefined;
}

function structuredAllowedCode(payload: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const root = payload as Record<string, unknown>;
  const hasRootDiscriminator = hasOwnField(root, "code") || hasOwnField(root, "type");

  if (!hasOwnField(root, "error")) return exactAllowedCode(root, allowed);
  if (hasRootDiscriminator) return undefined;

  const nested = root.error;
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) return undefined;
  return exactAllowedCode(nested as Record<string, unknown>, allowed);
}

/**
 * Parse one bounded body and classify its structured code against both sets at once.
 *
 * One read, because the caller holds a `Response` whose body may only be consumed once per
 * clone and the two questions are asked about the same bytes.
 */
async function exhaustionCodeFromResponse(
  response: Response,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<{
  resetEligible?: CodexResetEligibleExhaustionCode;
  scoped?: CodexScopedExhaustionCode;
  hasOutput?: boolean;
  accountScoped?: boolean;
  usageLimitNamed?: boolean;
}> {
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true, maxBytes });
    if (!body.displaySafe || body.truncated || !body.text.trim()) return {};
    const payload = JSON.parse(body.text) as unknown;
    // JSON.parse silently keeps the last duplicate key, making contradictory
    // payloads order-dependent. Reject any duplicate at any object depth.
    if (isUnsafeJsonDocument(body.text)) return {};
    const record = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown> : undefined;
    const nestedError = record?.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? record.error as Record<string, unknown> : undefined;
    const hasOutput = (record !== undefined && containsCodexResponseOutput(record))
      || (nestedError !== undefined && containsCodexResponseOutput(nestedError));
    const accountScoped = !hasOutput
      && structuredAllowedCode(payload, ACCOUNT_EXHAUSTION_CODES) !== undefined;
    const usageLimitNamed = structuredAllowedCode(payload, USAGE_LIMIT_CODES) !== undefined;
    const resetEligible = structuredAllowedCode(payload, RESET_ELIGIBLE_CODES);
    if (resetEligible !== undefined) {
      return { resetEligible: resetEligible as CodexResetEligibleExhaustionCode, accountScoped, hasOutput, usageLimitNamed };
    }
    const scoped = structuredAllowedCode(payload, SCOPED_EXHAUSTION_CODES);
    return { ...(scoped ? { scoped: scoped as CodexScopedExhaustionCode } : {}), accountScoped, hasOutput, usageLimitNamed };
  } catch {
    // Classification must fail closed. A malformed, oversized, consumed, or
    // cancelled body cannot authorize an irreversible reset-credit operation.
    return {};
  }
}

/** Quota evidence for automatic routing. This grants no reset-credit authority. */
export async function codexQuotaRotationScope(
  response: Response, signal?: AbortSignal, effectiveStatus: number = response.status,
): Promise<"account" | "non_account" | undefined> {
  const directQuotaStatus = response.status === 429 || response.status === 402;
  if (!directQuotaStatus && effectiveStatus !== 429 && effectiveStatus !== 402) return undefined;
  const { accountScoped, scoped, hasOutput } = await exhaustionCodeFromResponse(response, signal);
  if (scoped || hasOutput) return "non_account";
  return directQuotaStatus && accountScoped ? "account" : undefined;
}

export async function codexUsageLimitNamed(response: Response, maxBytes?: number): Promise<boolean> {
  return (await exhaustionCodeFromResponse(response, undefined, maxBytes)).usageLimitNamed === true;
}

export async function codexScopedExhaustionCode(
  response: Response,
  options: { signal?: AbortSignal } = {},
): Promise<CodexScopedExhaustionCode | undefined> {
  return (await exhaustionCodeFromResponse(response, options.signal)).scoped;
}

/** Classify an upstream Codex rejection before any response event is exposed. */
export async function classifyCodexPreStreamRejection(
  response: Response,
  options: { signal?: AbortSignal } = {},
): Promise<CodexPreStreamRejection> {
  const status = response.status;
  if (status === 401) return rejection(status, "authentication-error");
  if (status === 403) {
    const denial = await denialFromResponse(response, options.signal);
    return { ...rejection(status, "permission-error"), ...(denial ? { denial } : {}) };
  }
  if (TRANSIENT_SERVER_STATUSES.has(status)) return rejection(status, "transient-server-error");
  if (status !== 429 && status !== 402) return rejection(status, "other");

  const { resetEligible: semanticCode, scoped } = await exhaustionCodeFromResponse(
    response,
    options.signal,
  );
  if (semanticCode) {
    return rejection(status, "reset-eligible-exhaustion", {
      alternateRetryEligible: true,
      semanticCode,
    });
  }
  if (scoped) {
    return rejection(status, "scoped-quota-exhaustion", {
      alternateRetryEligible: true,
      scopedExhaustionCode: scoped,
    });
  }
  return rejection(
    status,
    status === 429 ? "generic-rate-limit" : "unverified-billing-or-quota",
    { alternateRetryEligible: true },
  );
}
