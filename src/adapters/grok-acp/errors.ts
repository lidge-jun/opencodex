/** Closed failure codes and fixed proxy-owned error envelopes for Grok Build (ACP). */
import { markProxyError } from "../../lib/client-error-body";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { AdapterEvent } from "../../types";
import { GROK_ACP_PROVIDER_ID } from "./metadata";
import {
  GROK_NEEDS_LOGIN_MESSAGE,
  GROK_NOT_ELIGIBLE_MESSAGE,
  GROK_QUOTA_EXHAUSTED_MESSAGE,
} from "./quota";

export type GrokAcpFailureCode =
  | "required_tool_contract_unsatisfied"
  | "grok_acp_needs_login"
  | "grok_acp_not_eligible"
  | "grok_acp_quota_exhausted"
  | "grok_acp_unavailable"
  | "grok_acp_protocol"
  | "grok_acp_cancelled"
  | "grok_acp_turn_limit"
  | "grok_acp_model_not_offered"
  | "grok_acp_model_unproven"
  | "grok_acp_model_switched"
  | "grok_acp_invalid_proxy"
  | "grok_acp_tool_catalog"
  | "unsupported_input_modality";

type GrokErrorEvent = Extract<AdapterEvent, { type: "error" }>;

const GROK_FALLBACK_MESSAGES: Record<string, string> = {
  required_tool_contract_unsatisfied: "Grok Build (ACP) did not return the required client tool call.",
  grok_acp_unavailable: "Grok Build (ACP) CLI could not be started.",
  grok_acp_protocol: "Grok Build (ACP) ended the turn without a valid ACP answer.",
  grok_acp_cancelled: "Grok Build (ACP) cancelled the turn.",
  grok_acp_turn_limit: "Grok Build (ACP) stopped at its turn request limit.",
  grok_acp_model_unproven: "Grok Build (ACP) did not confirm the requested model.",
  grok_acp_model_switched: "Grok Build (ACP) switched away from the requested model during the turn.",
};

export function grokErrorEvent(code: GrokAcpFailureCode, detail?: string): GrokErrorEvent {
  debugProviderDiagnostic(GROK_ACP_PROVIDER_ID, "failure", { code });
  return markProxyError(grokFailure(code, detail), undefined, code);
}

function grokFailure(code: GrokAcpFailureCode, detail?: string): GrokErrorEvent {
  if (code === "grok_acp_needs_login") {
    return { type: "error", status: 401, errorType: "authentication_error", code, message: detail || GROK_NEEDS_LOGIN_MESSAGE };
  }
  if (code === "grok_acp_not_eligible") {
    return { type: "error", status: 403, errorType: "permission_error", code, message: detail || GROK_NOT_ELIGIBLE_MESSAGE };
  }
  if (code === "grok_acp_quota_exhausted") {
    return { type: "error", status: 429, errorType: "rate_limit_error", code, message: detail || GROK_QUOTA_EXHAUSTED_MESSAGE };
  }
  if (
    code === "grok_acp_model_not_offered"
    || code === "grok_acp_invalid_proxy"
    || code === "grok_acp_tool_catalog"
    || code === "unsupported_input_modality"
  ) {
    return { type: "error", status: 400, errorType: "invalid_request_error", code, message: detail || "Invalid Grok Build (ACP) request." };
  }
  const status = code === "grok_acp_unavailable" ? 503 : 502;
  return {
    type: "error",
    status,
    errorType: status === 503 ? "api_error" : "upstream_error",
    code,
    message: detail || GROK_FALLBACK_MESSAGES[code] || GROK_FALLBACK_MESSAGES.grok_acp_protocol!,
  };
}
