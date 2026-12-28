/**
 * D8 policy guard for the separate `codex-app-server` provider adapter.
 *
 * Enforces the SIWC (Sign in with ChatGPT) no-account-rotation rule:
 * - Automatic account cycling (`auto_rotate`, `pool_failover`, `round_robin`, `least_used`,
 *   multi-profile candidate lists, or quota/rate-limit/error failover triggers) is blocked on
 *   SIWC accounts to protect app-level ChatGPT registration.
 * - Unknown auth state fails closed as SIWC-protected until proven otherwise.
 * - Only explicit manual profile selection is permitted, and `codex-app-server` never falls back
 *   silently to the separate `openai-codex` OAuth pool.
 */
import { validCodexAppServerProfileName, type CodexAppServerProfileAuthKind } from "./profiles";

export const CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED = "codex_app_server_siwc_rotation_blocked";
export const CODEX_APP_SERVER_PROFILE_REQUIRED = "codex_app_server_profile_required";

export type CodexAppServerAuthKind = CodexAppServerProfileAuthKind;

export type CodexAppServerSelectionMode =
  | "manual"
  | "auto_rotate"
  | "pool_failover"
  | "round_robin"
  | "least_used";

export type CodexAppServerSelectionTrigger =
  | "user_selected"
  | "quota_exhausted"
  | "rate_limit"
  | "error_failover";

export interface SiwcRotationPolicyInput {
  readonly authKind: CodexAppServerAuthKind;
  readonly selectionMode: CodexAppServerSelectionMode;
  readonly profileName?: string;
  readonly candidateProfiles?: readonly string[];
  readonly triggeredBy?: CodexAppServerSelectionTrigger;
  /** Must never be enabled: `codex-app-server` is strictly separate from `openai-codex` OAuth pool. */
  readonly allowOpenAiCodexPoolFallback?: boolean;
}

export interface CodexAppServerPolicyRefusal {
  readonly allowed: false;
  readonly status: 403;
  readonly errorType: "permission_error";
  readonly code: typeof CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED | typeof CODEX_APP_SERVER_PROFILE_REQUIRED;
  readonly message: string;
  readonly retryable: false;
}

export type SiwcRotationPolicyVerdict =
  | { readonly allowed: true; readonly profileName: string }
  | CodexAppServerPolicyRefusal;

const SIWC_ROTATION_MESSAGE =
  "Automatic account rotation and pool failover are disabled for Codex (App Server) Sign in with ChatGPT (SIWC) profiles to protect app-level registration. Select a single profile manually instead.";

const POOL_FALLBACK_MESSAGE =
  "Codex (App Server) is a separate provider and cannot automatically fall back to the OpenAI (Codex OAuth) account pool.";

const PROFILE_REQUIRED_MESSAGE =
  "Codex (App Server) requires an explicitly selected named profile isolated from default ~/.codex.";

/**
 * Returns true when an account is subject to the D8 SIWC no-rotation guard.
 * Fail-closed: `"unknown"` and `"none"` are treated as protected so an unverified profile
 * can never enter an automatic rotation loop.
 */
export function isSiwcRotationProtected(authKind: CodexAppServerAuthKind): boolean {
  return authKind !== "api_key";
}

function refuse(
  code: CodexAppServerPolicyRefusal["code"],
  message: string,
): CodexAppServerPolicyRefusal {
  return {
    allowed: false,
    status: 403,
    errorType: "permission_error",
    code,
    message,
    retryable: false,
  };
}

/** Evaluate whether a profile selection/dispatch complies with D8 SIWC no-account-rotation rules. */
export function evaluateSiwcRotationPolicy(input: SiwcRotationPolicyInput): SiwcRotationPolicyVerdict {
  if (input.allowOpenAiCodexPoolFallback === true) {
    return refuse(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED, POOL_FALLBACK_MESSAGE);
  }

  const protectedAccount = isSiwcRotationProtected(input.authKind);
  if (protectedAccount) {
    if (input.selectionMode !== "manual") {
      return refuse(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED, SIWC_ROTATION_MESSAGE);
    }
    if (input.triggeredBy && input.triggeredBy !== "user_selected") {
      return refuse(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED, SIWC_ROTATION_MESSAGE);
    }
    if (input.candidateProfiles && input.candidateProfiles.length > 1) {
      return refuse(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED, SIWC_ROTATION_MESSAGE);
    }
  }

  if (!input.profileName || !validCodexAppServerProfileName(input.profileName)) {
    return refuse(CODEX_APP_SERVER_PROFILE_REQUIRED, PROFILE_REQUIRED_MESSAGE);
  }

  return { allowed: true, profileName: input.profileName };
}

export class CodexAppServerPolicyError extends Error {
  constructor(readonly refusal: CodexAppServerPolicyRefusal) {
    super(refusal.message);
    this.name = "CodexAppServerPolicyError";
  }
}

/** Throw {@link CodexAppServerPolicyError} unless manual single-profile selection passes D8. */
export function assertManualProfileSelection(input: SiwcRotationPolicyInput): string {
  const verdict = evaluateSiwcRotationPolicy(input);
  if (!verdict.allowed) throw new CodexAppServerPolicyError(verdict);
  return verdict.profileName;
}

/** Convenience wrapper returning the refusal object for `runTurn` preflight, or undefined when allowed. */
export function codexAppServerTurnPolicyRefusal(
  input: SiwcRotationPolicyInput,
): CodexAppServerPolicyRefusal | undefined {
  const verdict = evaluateSiwcRotationPolicy(input);
  return verdict.allowed ? undefined : verdict;
}
