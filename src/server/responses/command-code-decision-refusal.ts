import { markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { COMMAND_CODE_DECISION_MODEL_MESSAGE, isCommandCodeDecisionRoute } from "../../providers/command-code-decision-models";
import type { OcxProviderConfig } from "../../types";
import { markPolicyCandidateRefusal } from "./policy-request-scope";

export function commandCodeDecisionRouteRefusal(
  provider: Pick<OcxProviderConfig, "baseUrl">, modelId: string, logCtx: object,
): Response | undefined {
  if (!isCommandCodeDecisionRoute(provider, modelId)) return undefined;
  rememberProxyErrorMessage(logCtx, COMMAND_CODE_DECISION_MODEL_MESSAGE, { status: 404, type: "invalid_request_error", code: "model_not_found" });
  return markPolicyCandidateRefusal(markProxyError(new Response(JSON.stringify({ error: {
    type: "invalid_request_error", code: "model_not_found", param: null, message: COMMAND_CODE_DECISION_MODEL_MESSAGE,
  } }), { status: 404, headers: { "Content-Type": "application/json" } })));
}
