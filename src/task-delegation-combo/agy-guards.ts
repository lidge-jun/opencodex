/**
 * Safety guards for whole-task Antigravity (`agy-acp`) delegation:
 * - Recursive delegation guard (`OCX_AGY_DELEGATION_ACTIVE` / `OCX_AGY_DELEGATION_DEPTH`).
 * - Fixed-text safe ACP error classifier (401 / 403 / 429) that never leaks raw child text.
 * - Per-pool 401/403 circuit breaker, 429 rate-limit backoff cooldown,
 *   consecutive-failure cooldown, and temporary model exclusion registry.
 */
import type { AgyRecoveryPlan } from "../adapters/agy-acp/recovery";
import type { AgyDelegationStatus } from "../agy-delegation/types";

export const AGY_DELEGATION_ACTIVE_ENV = "OCX_AGY_DELEGATION_ACTIVE";
export const AGY_DELEGATION_DEPTH_ENV = "OCX_AGY_DELEGATION_DEPTH";

export const DEFAULT_AUTH_CIRCUIT_TTL_MS = 30 * 60_000;
export const DEFAULT_RATE_LIMIT_BASE_COOLDOWN_MS = 60_000;
export const DEFAULT_RATE_LIMIT_MAX_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_RATE_LIMIT_MAX_RESET_WAIT_MS = 30 * 60_000;
export const DEFAULT_RATE_LIMIT_MIN_RESET_WAIT_MS = 10_000;
export const DEFAULT_FAILURE_COOLDOWN_THRESHOLD = 3;
export const DEFAULT_FAILURE_BASE_COOLDOWN_MS = 30_000;
export const DEFAULT_FAILURE_MAX_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_MODEL_EXCLUSION_TTL_MS = 15 * 60_000;

export type AgyGuardErrorKind = "auth_401" | "forbidden_403" | "rate_limit_429" | "other";

export interface AgyGuardErrorClassification {
  kind: AgyGuardErrorKind;
  resetAtMs?: number;
}

export type AgyGuardAdmission =
  | { allowed: true }
  | {
    allowed: false;
    kind: "auth_circuit" | "rate_limit_cooldown" | "failure_cooldown";
    code: "agy_auth_circuit_open" | "agy_cooldown_active";
    status: AgyDelegationStatus;
    retryable: boolean;
    doNotRetry?: true;
    retryAfterMs: number;
    message: string;
  };

export interface AgyDelegationGuardsOptions {
  authCircuitTtlMs?: number;
  rateLimitBaseCooldownMs?: number;
  rateLimitMaxCooldownMs?: number;
  consecutiveFailureThreshold?: number;
  failureBaseCooldownMs?: number;
  failureMaxCooldownMs?: number;
  modelExclusionTtlMs?: number;
}

export interface AgyDelegationGuards {
  checkAdmission(now?: number): AgyGuardAdmission;
  beginAttempt(): number;
  recordAuthOrForbidden(kind: "auth_401" | "forbidden_403", now?: number, attemptId?: number): void;
  recordRateLimit(now?: number, resetAtMs?: number, attemptId?: number): void;
  recordFailure(now?: number, attemptId?: number): void;
  recordSuccess(attemptId?: number): void;
  excludeModel(model: string, now?: number, ttlMs?: number, attemptId?: number): void;
  isModelExcluded(model: string, now?: number): boolean;
  getExcludedModels(now?: number): ReadonlySet<string>;
  reset(): void;
}

function parseDepth(raw: string | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** True when the current process is already running inside a delegated Antigravity task. */
export function isRecursiveAgyDelegation(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[AGY_DELEGATION_ACTIVE_ENV]?.trim() === "1") return true;
  return parseDepth(env[AGY_DELEGATION_DEPTH_ENV]) >= 1;
}

/** Stamp recursive delegation marker env vars onto an outbound `agy` child environment. */
export function applyRecursiveDelegationMarkerEnv(
  childEnv: NodeJS.ProcessEnv,
  parentEnv: NodeJS.ProcessEnv = process.env,
): void {
  const nextDepth = parseDepth(parentEnv[AGY_DELEGATION_DEPTH_ENV]) + 1;
  childEnv[AGY_DELEGATION_ACTIVE_ENV] = "1";
  childEnv[AGY_DELEGATION_DEPTH_ENV] = String(nextDepth);
}

function collectSafeLowerText(rawError: {
  message?: unknown;
  data?: unknown;
}): string {
  const parts: string[] = [];
  if (typeof rawError.message === "string") parts.push(rawError.message.slice(0, 4_096));
  if (rawError.data && typeof rawError.data === "object") {
    const record = rawError.data as Record<string, unknown>;
    for (const key of ["code", "status", "reason", "error", "message", "type"]) {
      const value = record[key];
      if (typeof value === "string") parts.push(value.slice(0, 1_024));
      else if (typeof value === "number" && Number.isFinite(value)) parts.push(String(value));
    }
  } else if (typeof rawError.data === "string") {
    parts.push(rawError.data.slice(0, 4_096));
  }
  return parts.join(" ").toLowerCase();
}

function parseResetAtMs(resetAt: string | undefined): number | undefined {
  if (!resetAt) return undefined;
  const parsed = Date.parse(resetAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Classify a JSON-RPC error object into fixed-text guard categories without
 * exposing any child-authored message text.
 */
export function classifyAgyGuardError(
  rawError: {
    code?: unknown;
    message?: unknown;
    data?: unknown;
    signInRequired?: boolean;
    recovery?: AgyRecoveryPlan;
  },
  fallbackCode?: string,
): AgyGuardErrorClassification {
  const numCode = typeof rawError.code === "number" && Number.isSafeInteger(rawError.code)
    ? rawError.code
    : undefined;
  const dataStatus = rawError.data && typeof rawError.data === "object"
    ? (rawError.data as Record<string, unknown>).status
    : undefined;
  const statusCode = typeof dataStatus === "number" && Number.isSafeInteger(dataStatus)
    ? dataStatus
    : undefined;
  const lower = `${collectSafeLowerText(rawError)} ${(fallbackCode ?? "").toLowerCase()}`;
  if (statusCode === 429 || numCode === 429) {
    const resetAtMs = parseResetAtMs(rawError.recovery?.resetAt);
    return { kind: "rate_limit_429", ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
  }

  if (
    rawError.signInRequired === true
    || numCode === -32000
    || numCode === 401
    || statusCode === 401
    || lower.includes("unauthenticated")
    || lower.includes("unauthorized")
    || lower.includes("authentication required")
    || lower.includes("login required")
    || lower.includes("login_required")
    || lower.includes("not signed in")
    || lower.includes("http 401")
    || lower.includes("status 401")
    || lower.includes("status: 401")
  ) {
    return { kind: "auth_401" };
  }

  if (
    numCode === 403
    || statusCode === 403
    || lower.includes("permission_denied")
    || lower.includes("access_denied")
    || lower.includes("account_suspended")
    || lower.includes("suspended")
    || lower.includes("forbidden")
    || lower.includes("http 403")
    || lower.includes("status 403")
    || lower.includes("status: 403")
  ) {
    return { kind: "forbidden_403" };
  }

  if (
    rawError.recovery?.kind === "quota_exhausted"
    || lower.includes("resource_exhausted")
    || lower.includes("quota_exhausted")
    || lower.includes("rate_limit")
    || lower.includes("rate limit")
    || lower.includes("too many requests")
    || lower.includes("http 429")
    || lower.includes("status 429")
    || lower.includes("status: 429")
  ) {
    const resetAtMs = parseResetAtMs(rawError.recovery?.resetAt);
    return { kind: "rate_limit_429", ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
  }

  return { kind: "other" };
}

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase();
}

export function createAgyDelegationGuards(options: AgyDelegationGuardsOptions = {}): AgyDelegationGuards {
  const authCircuitTtlMs = options.authCircuitTtlMs ?? DEFAULT_AUTH_CIRCUIT_TTL_MS;
  const rateLimitBaseMs = options.rateLimitBaseCooldownMs ?? DEFAULT_RATE_LIMIT_BASE_COOLDOWN_MS;
  const rateLimitMaxMs = options.rateLimitMaxCooldownMs ?? DEFAULT_RATE_LIMIT_MAX_COOLDOWN_MS;
  const failureThreshold = Math.max(1, options.consecutiveFailureThreshold ?? DEFAULT_FAILURE_COOLDOWN_THRESHOLD);
  const failureBaseMs = options.failureBaseCooldownMs ?? DEFAULT_FAILURE_BASE_COOLDOWN_MS;
  const failureMaxMs = options.failureMaxCooldownMs ?? DEFAULT_FAILURE_MAX_COOLDOWN_MS;
  const modelExclusionTtlMs = options.modelExclusionTtlMs ?? DEFAULT_MODEL_EXCLUSION_TTL_MS;

  let authCircuitUntil = 0;
  let authCircuitKind: "auth_401" | "forbidden_403" | undefined;
  let rateLimitCooldownUntil = 0;
  let rateLimitStreak = 0;
  let failureCooldownUntil = 0;
  let consecutiveFailures = 0;
  let nextAttemptId = 0;
  let latestCompletedAttemptId = 0;
  let latestSuccessAttemptId = 0;
  const excludedModels = new Map<string, number>();

  const pruneExcluded = (now: number): void => {
    for (const [key, expiresAt] of excludedModels) {
      if (expiresAt <= now) excludedModels.delete(key);
    }
  };

  return {
    checkAdmission(now = Date.now()): AgyGuardAdmission {
      if (authCircuitUntil > now) {
        const retryAfterMs = Math.max(0, authCircuitUntil - now);
        return {
          allowed: false,
          kind: "auth_circuit",
          code: "agy_auth_circuit_open",
          status: "unavailable",
          retryable: false,
          doNotRetry: true,
          retryAfterMs,
          message: authCircuitKind === "forbidden_403"
            ? `Antigravity delegation is blocked after a 403/forbidden refusal. Verify account access and wait ${Math.ceil(retryAfterMs / 1000)} seconds before retrying manually.`
            : `Antigravity delegation is blocked after a 401/authentication failure. Run \`agy acp --login\`. Login does not reset the circuit. Wait ${Math.ceil(retryAfterMs / 1000)} seconds before retrying manually.`,
        };
      }
      if (rateLimitCooldownUntil > now) {
        const retryAfterMs = Math.max(0, rateLimitCooldownUntil - now);
        return {
          allowed: false,
          kind: "rate_limit_cooldown",
          code: "agy_cooldown_active",
          status: "quota_exhausted",
          retryable: true,
          retryAfterMs,
          message: `Antigravity delegation is cooling down after rate limiting (retry in ${Math.ceil(retryAfterMs / 1000)}s).`,
        };
      }
      if (failureCooldownUntil > now) {
        const retryAfterMs = Math.max(0, failureCooldownUntil - now);
        return {
          allowed: false,
          kind: "failure_cooldown",
          code: "agy_cooldown_active",
          status: "unavailable",
          retryable: true,
          retryAfterMs,
          message: `Antigravity delegation is cooling down after consecutive failures (retry in ${Math.ceil(retryAfterMs / 1000)}s).`,
        };
      }
      return { allowed: true };
    },

    beginAttempt(): number {
      return ++nextAttemptId;
    },

    recordAuthOrForbidden(kind: "auth_401" | "forbidden_403", now = Date.now(), attemptId?: number): void {
      if (attemptId !== undefined && attemptId < latestSuccessAttemptId) return;
      latestCompletedAttemptId = Math.max(latestCompletedAttemptId, attemptId ?? nextAttemptId + 1);
      authCircuitKind = kind;
      authCircuitUntil = Math.max(authCircuitUntil, now + authCircuitTtlMs);
    },

    recordRateLimit(now = Date.now(), resetAtMs?: number, attemptId?: number): void {
      if (attemptId !== undefined && attemptId < latestSuccessAttemptId) return;
      latestCompletedAttemptId = Math.max(latestCompletedAttemptId, attemptId ?? nextAttemptId + 1);
      rateLimitStreak++;
      let waitMs: number;
      if (resetAtMs !== undefined && Number.isFinite(resetAtMs) && resetAtMs > now) {
        waitMs = Math.min(
          DEFAULT_RATE_LIMIT_MAX_RESET_WAIT_MS,
          Math.max(DEFAULT_RATE_LIMIT_MIN_RESET_WAIT_MS, resetAtMs - now),
        );
      } else {
        waitMs = Math.min(rateLimitMaxMs, rateLimitBaseMs * (2 ** Math.max(0, rateLimitStreak - 1)));
      }
      rateLimitCooldownUntil = Math.max(rateLimitCooldownUntil, now + waitMs);
    },

    recordFailure(now = Date.now(), attemptId?: number): void {
      if (attemptId !== undefined && attemptId < latestSuccessAttemptId) return;
      latestCompletedAttemptId = Math.max(latestCompletedAttemptId, attemptId ?? nextAttemptId + 1);
      consecutiveFailures++;
      if (consecutiveFailures >= failureThreshold) {
        const exponent = consecutiveFailures - failureThreshold;
        const waitMs = Math.min(failureMaxMs, failureBaseMs * (2 ** exponent));
        failureCooldownUntil = Math.max(failureCooldownUntil, now + waitMs);
      }
    },

    recordSuccess(attemptId?: number): void {
      if (attemptId !== undefined && attemptId < latestCompletedAttemptId) return;
      latestCompletedAttemptId = Math.max(latestCompletedAttemptId, attemptId ?? nextAttemptId + 1);
      latestSuccessAttemptId = attemptId ?? nextAttemptId + 1;
      consecutiveFailures = 0;
      rateLimitStreak = 0;
      failureCooldownUntil = 0;
      rateLimitCooldownUntil = 0;
      authCircuitUntil = 0;
      authCircuitKind = undefined;
    },

    excludeModel(model: string, now = Date.now(), ttlMs = modelExclusionTtlMs, attemptId?: number): void {
      if (attemptId !== undefined && attemptId < latestSuccessAttemptId) return;
      const key = normalizeModelKey(model);
      if (!key) return;
      excludedModels.set(key, now + Math.max(1, ttlMs));
    },

    isModelExcluded(model: string, now = Date.now()): boolean {
      pruneExcluded(now);
      const key = normalizeModelKey(model);
      if (!key) return false;
      const expiresAt = excludedModels.get(key);
      return expiresAt !== undefined && expiresAt > now;
    },

    getExcludedModels(now = Date.now()): ReadonlySet<string> {
      pruneExcluded(now);
      return new Set(excludedModels.keys());
    },

    reset(): void {
      // Invalidate in-flight attempts while keeping IDs unique across resets.
      latestCompletedAttemptId = nextAttemptId + 1;
      latestSuccessAttemptId = latestCompletedAttemptId;
      authCircuitUntil = 0;
      authCircuitKind = undefined;
      rateLimitCooldownUntil = 0;
      rateLimitStreak = 0;
      failureCooldownUntil = 0;
      consecutiveFailures = 0;
      excludedModels.clear();
    },
  };
}
