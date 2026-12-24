import { CodexDaybreakSelectionError } from "../../codex/daybreak-model-choice";
import { ULTRA_FAST_UNAVAILABLE_MESSAGE } from "../../codex/model-entitlements";
import { markProxyError, markProxyQuotaExhaustion } from "../../lib/client-error-body";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { formatErrorResponse } from "../../bridge";
import { formatClientRetryAfter } from "../../lib/client-retry-after";
import { markLocalRefusalNonReplayable } from "../../lib/upstream-retry";
import { markPolicyCandidateRefusal } from "./policy-request-scope";
import {
  CodexAccountCooldownError, CodexMainAccountHardLockError, CodexMainAccountCreditsOffError, CodexPoolAccountCreditsOffError, CodexReserveUnavailableError, CodexRecoveryWithheldError,
  codexMainProfileDrainingResponse,
  cooldownErrorResponse,
  CodexAuthContextError,
  CodexDirectAuthenticationError,
  CodexMainProfileDrainingError,
  CodexMainSubstitutionUnavailableError,
  CodexModelAvailabilityError,
  CodexPoolAuthenticationError,
  CodexThreadAffinityExpiredError,
} from "../../codex/auth-context";
import {
  MAIN_CODEX_ACCOUNT_ID,
  MainAccountTokenRefreshError,
  MainAuthJsonChangedDuringRefreshError,
} from "../../codex/main-account";
import { NativeProfileError } from "../../codex/native-profile-types";
import { markCodexAccountCooldownResponse } from "../../codex/account-cooldown-response";

export interface CodexAuthContextErrorResponseOptions {
  accountSelector?: string;
  /** An unsent, portable candidate inside an admitted failover chain. */
  poolCandidate?: boolean;
  now: number;
}

/** A prepared Auto upgrade lost permission locally. This is not a target quota refusal. */
export class CodexAutoSpeedDispatchError extends CodexModelAvailabilityError {
  constructor() { super("temporarily_unavailable", ULTRA_FAST_UNAVAILABLE_MESSAGE); }
}

export function codexModelAvailabilityErrorResponse(error: CodexModelAvailabilityError): Response {
  if (error.reason === "temporarily_unavailable") {
    const refusal = markProxyError(formatErrorResponse(429, "rate_limit_error", error.message), "model_availability");
    // A grant lost while queued concerns this Auto send only. Do not hop or cool the Combo target.
    if (error instanceof CodexAutoSpeedDispatchError) markLocalRefusalNonReplayable(refusal);
    return refusal;
  }
  return markProxyError(formatErrorResponse(400, "invalid_request_error", error.message), "model_availability");
}

/** Actionable sign-in guidance without guessing which upstream revocation cause occurred. */
export const CODEX_MAIN_SIGN_IN_REQUIRED_MESSAGE =
  "Codex main account needs sign-in. Run `codex login` to sign in again.";

export function nativeMainRefreshFailureResponse(error: unknown): Response {
  if (error instanceof MainAccountTokenRefreshError && error.reason === "reauth") {
    // Same sentence the quarantine produces on every later request, so the first refusal and the
    // ones after it do not describe one dead credential two different ways.
    return markProxyError(formatErrorResponse(401, "authentication_error", CODEX_MAIN_SIGN_IN_REQUIRED_MESSAGE));
  }
  if (error instanceof MainAccountTokenRefreshError
    || error instanceof MainAuthJsonChangedDuringRefreshError
    || (error instanceof NativeProfileError && error.retryable)) {
    // A bare "retry this request" reads as a transient server fault, which is how #4212's reporter
    // concluded the proxy had broken while one account was the thing that needed them. The refusal
    // stays a retryable 503 because the refresh genuinely may succeed, but it now names what is
    // failing and what to do when retrying stops helping.
    //
    // It says "sign in to the main Codex account again" and deliberately does NOT say
    // "reauthentication", for the same reason the pool counterpart does not — see
    // `poolCredentialRefreshIncompleteResponse` in ./core.ts. `classifyError` runs
    // `isAuthenticationMessage` before it reaches the `status === 503` arm, and that check is
    // status-blind on the bare substring "authentication", which "reauthentication" contains.
    // A body carrying that word is reclassified to `authentication_error` / `invalid_api_key`
    // even though the HTTP status stays 503, and Codex keys its retry-after backoff on
    // `server_is_overloaded` — so the word alone turns a transient refresh into what reads as a
    // bad API key and the client stops retrying. The pool path documented this trap and this one
    // walked into it anyway, which is why the test below now asserts the classification and not
    // just the sentence.
    const response = markProxyError(formatErrorResponse(
      503,
      "server_busy",
      "Codex main credential refresh did not complete; retry this request. "
        + "If it keeps failing, sign in to the main Codex account again.",
    ));
    const headers = new Headers(response.headers);
    headers.set("Retry-After", "1");
    return markProxyError(new Response(response.body, { status: response.status, headers }));
  }
  return markProxyError(formatErrorResponse(401, "authentication_error", "No usable Codex main credential to serve this request"));
}

/**
 * The recovery hold's overload verdict, stated rather than inferred. `formatErrorResponse` derives
 * the code from message text, and this message names a masked account label: a label ending in
 * "ntfs" reads as a local ACL failure and turned the overload into `upstream_server_error`, which
 * Codex does not back off on. The code is fixed here; the message is carried unchanged.
 */
function recoveryWithheldResponse(message: string, retryAfter: string): Response {
  return new Response(JSON.stringify({ error: { message, type: "server_error", code: "server_is_overloaded" } }), {
    status: 503,
    headers: { "Content-Type": "application/json", "Retry-After": retryAfter },
  });
}

function poolPlacementResponse(error: CodexPoolAuthenticationError, candidate = false): Response {
  const { placement } = error;
  let response: Response;
  if (placement === "quota") {
    response = markProxyError(formatErrorResponse(
      429, "rate_limit_error", "Automatic Codex Pool selection is limited by quota or cooldown",
    ), "cooldown");
  } else if (placement === "policy") {
    response = markProxyError(formatErrorResponse(
      403, "permission_denied", "Automatic Codex Pool selection is disabled by account policy",
    ), "scope");
  } else if (placement === "health") {
    response = markProxyError(recoveryWithheldResponse(
      "Codex Pool has no available account while temporary health holds are active", "30",
    ), "recovery");
  } else {
    response = credentialRefusal(error);
  }
  // Let the chain apply its own hop and spend guards. A local hold does
  // not prove upstream exhaustion for quota-only failover.
  if (candidate) return markPolicyCandidateRefusal(response, "pool-placement");
  markLocalRefusalNonReplayable(response);
  return response;
}

function credentialRefusal(error: CodexPoolAuthenticationError | CodexDirectAuthenticationError): Response {
  return markProxyError(formatErrorResponse(401, "authentication_error",
    error instanceof CodexPoolAuthenticationError && error.quarantinedMain
      ? CODEX_MAIN_SIGN_IN_REQUIRED_MESSAGE : error.message));
}

/** Sidecars keep their original admission refusal for paused or unavailable stored
 * auth. Only a transient hold should advertise recovery to these callers. */
export function codexSidecarPoolErrorResponse(error: CodexPoolAuthenticationError): Response {
  return error.placement === "health"
    ? poolPlacementResponse(error)
    : formatErrorResponse(401, "authentication_error", error.message);
}

/** Shared HTTP contract for Codex auth-context failures on Responses surfaces. */
export function mapCodexAuthContextErrorToResponse(
  error: unknown,
  options: CodexAuthContextErrorResponseOptions,
): Response | undefined {
  if (error instanceof CodexInstallationIdUnavailableError) {
    return markProxyError(formatErrorResponse(503, "server_busy", error.message));
  }
  if (error instanceof CodexDaybreakSelectionError) {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", error.message), "model_availability");
  }
  // A local recovery hold refused this request before inference, not because quota ran out.
  // Preserve the limiter's deadline; this response does not admit an early recovery probe.
  if (error instanceof CodexRecoveryWithheldError) {
    const retryAfter = formatClientRetryAfter(Math.max(1, Math.ceil((error.cooldownUntil - options.now) / 1000)))!;
    return markProxyError(recoveryWithheldResponse(error.message, retryAfter), "recovery");
  }
  if (error instanceof CodexAccountCooldownError) {
    const response = cooldownErrorResponse(error, options.now, options.accountSelector);
    if (error instanceof CodexMainAccountCreditsOffError || error instanceof CodexPoolAccountCreditsOffError) {
      return markProxyQuotaExhaustion(response);
    }
    // Exact class only (#7850): main hard-lock, credit, Reserve and future
    // policy subclasses keep their own retry semantics, including in combo target cooldowns.
    const presentation = error instanceof CodexMainAccountHardLockError ? "hard_lock"
      : error instanceof CodexReserveUnavailableError ? undefined
      : options.accountSelector ? "cooldown_pinned" : "cooldown";
    return markProxyError(error.constructor === CodexAccountCooldownError ? markCodexAccountCooldownResponse(response) : response, presentation,
      error instanceof CodexMainAccountHardLockError ? "usage_limit_reached" : undefined);
  }
  if (error instanceof CodexMainProfileDrainingError) {
    return markProxyError(codexMainProfileDrainingResponse());
  }
  if (error instanceof CodexThreadAffinityExpiredError) {
    return markProxyError(formatErrorResponse(
      409,
      "invalid_request_error",
      "Codex thread account affinity expired; start a new session",
    ));
  }
  if (error instanceof CodexAuthContextError) {
    if (error.accountId === MAIN_CODEX_ACCOUNT_ID) {
      return nativeMainRefreshFailureResponse(error.cause);
    }
    return markProxyError(formatErrorResponse(
      401,
      "authentication_error",
      "Selected Codex account needs reauthentication",
    ));
  }
  if (error instanceof CodexModelAvailabilityError) {
    return codexModelAvailabilityErrorResponse(error);
  }
  if (error instanceof CodexPoolAuthenticationError && error.placement) {
    return poolPlacementResponse(error, options.poolCandidate);
  }
  if (error instanceof CodexPoolAuthenticationError || error instanceof CodexDirectAuthenticationError) {
    return credentialRefusal(error);
  }
  if (error instanceof CodexMainSubstitutionUnavailableError) {
    return markProxyError(formatErrorResponse(
      401,
      "authentication_error",
      "No usable Codex main credential to serve this request",
    ));
  }
  return undefined;
}
