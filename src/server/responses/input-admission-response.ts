import { formatErrorResponse } from "../../bridge";
import { nativeContextLimits } from "../../codex/catalog";
import { clientFacingModelText, type ClientFacingModelLabel } from "../../lib/error-destination";
import { markProxyError } from "../../lib/client-error-body";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { resolvedAdapterWire } from "../../responses/continuation-ownership";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import type { RequestLogContext } from "../request-log";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { streamingContextOverflowResponse } from "./context-overflow";
import type { HandleResponsesOptions } from "./core-options";
import { checkComboTargetInputAdmission, checkInputAdmission, inputAdmissionRefusalMessage } from "./input-admission";

/** Check each selected target before dispatch. The compaction turn must be able to shrink a full context. */
export function preparedInputRefusal(
  parsed: OcxParsedRequest, route: Pick<RouteResult, "provider" | "providerName">, config: OcxConfig, options: HandleResponsesOptions,
  selector: ClientFacingModelLabel, stream: boolean, budget: TranslatorBudget, log: RequestLogContext,
): Response | undefined {
  if (parsed._compactionRequest === true) return;
  const combo = options.comboAttempt && options.comboContextDegraded !== true;
  // A Messages target receives a tool result's audio as a short text marker, not the bytes.
  const admission = combo
    ? checkComboTargetInputAdmission(parsed, route.provider, route.providerName, parsed.modelId, nativeContextLimits(config), {
        describeToolOutputAudio: resolvedAdapterWire(route.provider.adapter) === "anthropic",
      })
    : checkInputAdmission(parsed, route.provider, route.providerName, parsed.modelId, nativeContextLimits(config));
  if (admission.admitted) return;
  projectLocalModelRefusalLog(log, selector);
  if (stream && !options.comboAttempt) return streamingContextOverflowResponse(clientFacingModelText(selector), budget);
  // A combo may skip a target on a local pre-dispatch size refusal. Upstream context_length_exceeded remains terminal.
  return markProxyError(formatErrorResponse(413, "input_admission_refused", inputAdmissionRefusalMessage(admission, selector)), "input");
}
