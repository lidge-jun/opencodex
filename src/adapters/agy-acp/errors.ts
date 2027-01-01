/** Closed failure envelopes, constants, and account-pool error helpers for `agy-acp`. */
import { debugProviderDiagnostic } from "../../lib/debug";
import type { AdapterEvent } from "../../types";
import type { AcpFailureCode } from "./acp";
import { AGY_ACP_MIN_VERSION, type AgyVersionProbe } from "./binary";
import { retryableStartupError, rememberQuotaReset, type PoolRefusal } from "./failover";
import { AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE } from "./quota-banner";

/** Identity only: the transport is stdio. Never fetched. */
export const AGY_ACP_IDENTITY_URL = "https://antigravity.google/docs/cli/acp";
export const AGY_ACP_ARGS = ["acp", "--sandbox"] as const;
export const AGY_ACP_CANCEL_GRACE_MS = 1_500;
export const AGY_ACCOUNT_HINT = "Check the selected account with ocx account agy list and use agy 1.5.18+ for named accounts.";

type AgyErrorEvent = Extract<AdapterEvent, { type: "error" }>;

const LOGIN_MESSAGE = "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.";
const FAILURE_MESSAGES: Record<Exclude<AcpFailureCode, "agy_login_required">, string> = {
  agy_acp_harness_failed: "The Antigravity CLI harness failed during the turn.",
  agy_acp_turn_limit: "The Antigravity CLI stopped at its turn request limit before finishing the answer.",
  agy_acp_cancelled: "The Antigravity CLI cancelled the turn (for example after a refused permission request).",
  agy_acp_protocol: "The Antigravity CLI ended the turn without a valid ACP answer.",
  agy_acp_model_unproven: "The Antigravity CLI did not confirm the selected model, so the turn was not sent.",
  agy_acp_model_switched: "The Antigravity CLI switched away from the selected model during the turn; the turn was cancelled.",
  agy_acp_unsupported_selection: "The Antigravity CLI did not advertise a single model selector, so a supported model cannot be selected.",
  agy_acp_unavailable: "The Antigravity CLI could not be started.",
};

export function agyFailure(code: AcpFailureCode, detail?: string): AgyErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code });
  if (code === "agy_login_required") return { type: "error", status: 401, errorType: "authentication_error", code, message: LOGIN_MESSAGE };
  const status = code === "agy_acp_unavailable" ? 503 : 502;
  const message = detail ? `${FAILURE_MESSAGES[code]} (${detail})` : FAILURE_MESSAGES[code];
  return { type: "error", status, errorType: status === 503 ? "api_error" : "upstream_error", code, message };
}

export function agyStartupDrop(): AgyErrorEvent {
  return retryableStartupError({ ...agyFailure("agy_acp_unavailable", "Temporary connection failure. Please try again in 3s."), retryable: true, retryAfterSeconds: 3 });
}

export function emitAgyVersionFailure(version: Exclude<AgyVersionProbe, { ok: true }>, emit: (event: AdapterEvent) => void): void {
  emit(agyFailure("agy_acp_unavailable", version.reason === "too_old"
    ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required for ACP; found ${version.version}`
    : "the Antigravity CLI version could not be read"));
}

export function agyInvalidRequest(
  code:
    | "agy_acp_model_not_gemini" | "agy_acp_effort_not_offered" | "agy_acp_tool_catalog"
    | "agy_acp_invalid_proxy" | "unsupported_input_modality" | "agy_acp_model_not_offered"
    | "agy_acp_upstream_invalid_argument",
  message: string,
): AgyErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code });
  return { type: "error", status: 400, errorType: "invalid_request_error", code, message };
}

export function agyQuotaExhausted(resetAt?: string): AgyErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code: AGY_ACP_QUOTA_EXHAUSTED_CODE });
  return rememberQuotaReset({
    type: "error",
    status: 429,
    errorType: "rate_limit_error",
    code: AGY_ACP_QUOTA_EXHAUSTED_CODE,
    message: resetAt ? `${AGY_ACP_QUOTA_EXHAUSTED_MESSAGE} (resets at ${resetAt})` : AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
  }, resetAt);
}

export function agyChangedLogin(): AgyErrorEvent {
  return { ...agyFailure("agy_acp_unavailable", "the selected login changed before dispatch"), retryable: false };
}

/** No account can take the turn, and none was tried. */
export function agyPoolUnavailable(refusal: PoolRefusal): AgyErrorEvent {
  if (refusal.reason === "exhausted") {
    const event = agyQuotaExhausted();
    const next = refusal.retryAt === undefined ? "" : ` The next one is retried after ${new Date(refusal.retryAt).toISOString()}.`;
    return { ...event, message: `Every signed-in Antigravity account is out of quota for this model.${next}` };
  }
  return refusal.reason === "not_eligible"
    ? agyFailure("agy_acp_unavailable", "no signed-in account is eligible for Antigravity")
    : agyFailure("agy_login_required");
}
