import type {
  ResponsesRequestContext,
  ResponsesAdmissionState,
  PassthroughAdmissionState,
} from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesEffects } from "./response-effects";
import type { ResponsesSendBudget } from "./request-send-budget";
import { preparePassthroughExchange, type PassthroughAdapterHandoff } from "./passthrough-dispatch";
import { deliverPassthroughResponse } from "./passthrough-delivery";
import { guardDirectPassthroughBodyInactivity } from "../../lib/response-body-inactivity";
import { resolveStallTimeoutMs } from "../../stall-timeout";
import { releaseUpstreamHostAdmission } from "../../codex/upstream-host-health";
import { releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { attachResponseToolOwnership } from "./response-tool-ownership";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-forward-destination";
import { noteDeliveredCodexQuota } from "../hub-upstream-account";
import { createRegisteredAdvisorPlan } from "./advisor-plan-slot";
import { isBodyNonPersistable } from "../../responses/state";
import { estimateTokens } from "../../lib/token-estimate";

async function injectNativeGoalAssessment(
  context: ResponsesRequestContext,
  state: PreparedResponsesRequest,
): Promise<void> {
  const { config, options } = context;
  const { parsed, route } = state;
  const raw = parsed._rawBody;
  if (config.advisor?.policy !== "goal" || options.advisorInternal || options.nativeControl
    || parsed._compactionRequest || (parsed.previousResponseId && !parsed._previousResponseInputExpanded)
    || !isCanonicalOpenAiForwardProvider(route.provider) || !raw || typeof raw !== "object"
    || Array.isArray(raw) || !Array.isArray((raw as Record<string, unknown>).input)
    || isBodyNonPersistable(raw)) return;
  const messages = parsed.context.messages;
  try {
    const plan = await createRegisteredAdvisorPlan({
      config, parsed, workerIdentity: `${route.modelId} (provider ${route.providerName})`,
      workerModelId: route.modelId, workerProviderName: route.providerName,
      callerPrincipal: state.advisorCallerPrincipal, admissionScope: state.admissionScope,
      admissionPolicy: state.advisorAdmissionPolicy,
      abortSignal: options.abortSignal ? AbortSignal.any([context.req.signal, options.abortSignal]) : context.req.signal,
    });
    if (!plan || !await plan.preflightInject(parsed)) return;
    const injected = parsed.context.messages.slice(messages.length);
    if (!injected.length || injected.some(message =>
      (message.role !== "developer" && message.role !== "user") || typeof message.content !== "string")) return;
    const body = raw as Record<string, unknown>;
    parsed._rawBody = { ...body, input: [...body.input as unknown[], ...injected.map(message => ({
      role: message.role, content: message.content,
    }))] };
  } catch {
    console.warn("[advisor] native goal assessment unavailable; continuing with native goal workflow");
  } finally {
    parsed.context.messages = messages;
  }
}

/** Owns the native host lease across dispatch, recovery, and response construction. */
export async function executePassthroughResponse(
  requestContext: ResponsesRequestContext,
  admissionState: ResponsesAdmissionState,
  requestState: PreparedResponsesRequest,
  transportState: ResponsesTransport,
  sidecarState: ResponsesSidecarAuth,
  responseEffects: ResponsesEffects,
  sendBudgetState: ResponsesSendBudget,
): Promise<Response | PassthroughAdapterHandoff> {
  const nativeHostState: PassthroughAdmissionState = { lease: admissionState.pendingHostAdmissionLease };
  admissionState.pendingHostAdmissionLease = null;
  try {
    await injectNativeGoalAssessment(requestContext, requestState);
    if (requestContext.logCtx.spendNativeOutputCeilingTokens !== undefined) {
      requestContext.logCtx.spendInputEstimateTokens = Math.max(
        requestContext.logCtx.spendInputEstimateTokens ?? 0,
        estimateTokens(JSON.stringify(requestState.parsed._rawBody ?? {}), requestState.route.modelId),
      );
    }
    const nativeExchange = await preparePassthroughExchange(
      requestContext,
      admissionState,
      nativeHostState,
      requestState,
      transportState,
      responseEffects,
      sendBudgetState,
    );
    if (nativeExchange instanceof Response || nativeExchange.kind === "adapter-handoff") return nativeExchange;
    const response = await deliverPassthroughResponse(
      requestContext,
      admissionState,
      requestState,
      transportState,
      sidecarState,
      responseEffects,
      nativeExchange,
      sendBudgetState.dispatchSidecarSend,
    );
    // #9414: a candidate only; the external Responses turn settles the caller's pair from what it is given.
    if (isCanonicalOpenAiForwardProvider(requestState.route.provider)) noteDeliveredCodexQuota(admissionState.authCtx, response);
    // Delivery has already classified SSE (including a missing upstream content type)
    // and consumed bounded JSON/errors. Guard only its remaining direct body, outside
    // the relay/lifetime wrappers so their prefetch cannot arm our inactivity clock.
    return attachResponseToolOwnership(guardDirectPassthroughBodyInactivity(
      response,
      nativeExchange.upstream.signal,
      resolveStallTimeoutMs(requestContext.config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
    ), nativeExchange.providerExecutedCallTypes);
  } finally {
    if (nativeHostState.lease) {
      releaseUpstreamHostAdmission(nativeHostState.lease);
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
    }
  }
}
