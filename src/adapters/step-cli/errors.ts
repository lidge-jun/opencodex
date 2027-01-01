import type { AdapterEvent } from "../../types";
import type { StepProtocolErrorPayload } from "./stdio-frames";

type StepSessionErrorCode =
  | "step_cli_session_failed"
  | "step_cli_session_busy"
  | "step_cli_pool_full"
  | "step_cli_binary_missing"
  | "step_cli_capability_missing"
  | "step_cli_protocol_violation"
  | "step_cli_cleanup_failed"
  | "step_cli_workspace_unavailable"
  | "step_cli_not_logged_in"
  | "step_cli_subscription_cooldown"
  | "step_cli_invalid_request"
  | "step_cli_permission_denied"
  | "timeout";

export class StepSessionError extends Error {
  constructor(message: string, readonly code: StepSessionErrorCode = "step_cli_session_failed") {
    super(message);
    this.name = "StepSessionError";
  }
}

const SESSION_FAILURE = "StepCode could not complete the request.";

/** Child diagnostics are classifier input only. The resulting error is safe to publish. */
export function classifyStepChildError({ code, message, details }: StepProtocolErrorPayload): StepSessionError {
  const status = details?.status ?? details?.statusCode;
  const kind = code.toUpperCase();
  if (status === 400 || /^(400|INVALID_ARGUMENT|INVALID_REQUEST|BAD_REQUEST)$/.test(kind)) {
    return new StepSessionError("StepCode rejected the request.", "step_cli_invalid_request");
  }
  if (status === 403 || /^(403|FORBIDDEN|PERMISSION_DENIED)$/.test(kind)) {
    return new StepSessionError("StepCode denied access to this request.", "step_cli_permission_denied");
  }
  if (kind === "SESSION_BUSY") {
    return new StepSessionError("StepCode is still finishing its previous query.", "step_cli_session_busy");
  }
  if (status === 401 || /^(401|UNAUTHENTICATED|UNAUTHORIZED|NOT_LOGGED_IN|AUTH_REQUIRED|AUTHENTICATION_ERROR|TOKEN_EXPIRED)$/.test(kind) || /not signed in|please run \/login|未登录/i.test(message)) {
    return new StepSessionError("StepCode is not signed in. Run `step login` once and retry.", "step_cli_not_logged_in");
  }
  if (status === 429 || /^(429|RESOURCE_EXHAUSTED|RATE_LIMIT(?:ED|_EXCEEDED)?|QUOTA_EXCEEDED|INSUFFICIENT_QUOTA)$/.test(kind) || /quota|credit|429|rate limit/i.test(message)) {
    return new StepSessionError("StepCode subscription temporarily rate limited or out of quota.", "step_cli_subscription_cooldown");
  }
  if (status === 504 || /^(408|504|TIMEOUT|REQUEST_TIMEOUT|DEADLINE_EXCEEDED)$/.test(kind) || /did not answer .* in time|timed out/i.test(message)) {
    return new StepSessionError("StepCode timed out while processing the request.", "timeout");
  }
  return new StepSessionError(SESSION_FAILURE);
}

/** Failure text for this route. */

export function refusal(
  message: string,
  status: number,
  code: string,
  errorType = "invalid_request_error",
  retryable = false,
): AdapterEvent {
  return { type: "error", message, status, errorType, code, retryable };
}

/** Translate a transport failure into the actionable error an operator can act on. */
export function mapSessionFailure(error: unknown): AdapterEvent {
  const failure = error instanceof StepSessionError ? error : new StepSessionError(SESSION_FAILURE);
  switch (failure.code) {
    case "step_cli_permission_denied":
      return refusal(failure.message, 403, failure.code, "permission_error");
    case "step_cli_invalid_request":
    case "step_cli_binary_missing":
    case "step_cli_capability_missing":
      return refusal(failure.message, 400, failure.code);
    case "step_cli_not_logged_in":
      return refusal(failure.message, 401, failure.code, "authentication_error");
    case "step_cli_subscription_cooldown":
      return refusal(failure.message, 429, failure.code, "rate_limit_error");
    case "step_cli_pool_full":
      return refusal(failure.message, 503, failure.code, "server_error", true);
    case "timeout":
      return refusal(failure.message, 504, failure.code, "upstream_error", true);
    default:
      return refusal(failure.message, 502, failure.code, "upstream_error", true);
  }
}
