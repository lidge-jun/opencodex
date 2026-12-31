import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { formatErrorResponse } from "../../bridge";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { renewMainQuotaDispatchForAttempt } from "../../codex/main-account-cache";
import { ENCRYPTED_FUNCTION_OUTPUT_REJECTION } from "../../lib/errors";
import { isLocalUpstream } from "../../lib/local-upstream";
import { redactSecretString } from "../../lib/redact";
import { captureCurrentPhysicalSendUsage } from "../../lib/request-execution-budget";
import type { RequestFailureStage } from "../../lib/request-failure-model";
import { applyUpstreamRecoveryInit, errorDestinationLabel, hasUpstreamReplayRefusal, isAutomaticReplayBlocked, isConnectionResetError, prepareSameTarget429Wait, replayRefusalResponse, retainPacedRetryResponse, SendBudgetExhaustedError, settleOperatorReplacement } from "../../lib/upstream-retry";
import { providerAffinityGenerationIsCurrent } from "../../providers/api-key-selection";
import { rateLimitRetryDelayMs, type rateLimitRetryPolicyFor } from "../../providers/key-failover";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isXaiResponsesDestination } from "../../providers/xai-transport";
import { ContinuationReplayRequiredError } from "../../responses/continuation-replay-required";
import { resolveConnectTimeoutMs } from "../../stall-timeout";
import { beginDaybreakObservation } from "../../usage/daybreak-program";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { recordAdapterTier, recordAttemptCredentialSource, sealRequestAttemptIdentity, type RequestLogContext } from "../request-log";
import { collectProviderExecutedCallTypes } from "../responses-undeclared-tool-guard";
import { codexWsSocketDeathStage } from "./codex-ws-wire";
import { preflightComboStreamResponse } from "./combo-stream-preflight";
import { codexPoolAccountRoute } from "./core-codex-account";
import { clientCancelledResponse } from "./core-errors";
import { attemptOpaqueBlobRecovery, isEncryptedFunctionOutputRejection, outboundResponsesBodyCarriesEncryptedFunctionOutput, rememberVetoedReasoningCiphertextRejection, resetStreamedOpaqueBlobLogContext, retainedReasoningStreamCandidate, retainedReasoningStreamRejection, type OpaqueBlobRecoveryGuard } from "./core-opaque-recovery";
import type { PassthroughAdmissionState, ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { fetchWithHeaderTimeout } from "./header-timeout";
import { providerFetch } from "./provider-fetch";
import { safeHostLabel } from "./upstream-host";
import { createPacedDispatchGuard, createPacingDispatchObserver } from "./jev-quota-pacing-apply";
import { createNativeReplayGuard } from "./native-replay-guard";
import type { PassthroughAdapterHandoff, PassthroughCredentialReplay, PassthroughDispatchEnv, PassthroughDispatchState, PassthroughEffectsSlice, PassthroughRebuildFn, PassthroughRequestState, PassthroughSendBudgetState, PassthroughTransportState } from "./passthrough-send-recovery";
import { buildInitialPassthroughRequest, createPassthroughToolInspection } from "./passthrough-tool-inspection";
import { preSend } from "./pre-send";
import { attemptConsoleGoUploadRetry, attemptReasoningEffortDowngrade, discardResponseBody, type AttemptSingleShotGuard } from "./recovery-attempt-primitives";
import { ambiguousResendAllowanceFor, ambiguousResendAuthorizer, UnsafePhysicalReplacement } from "./reset-replay";
import { createUpstreamHostCircuitGuard, type UpstreamHostCircuitGuard } from "./upstream-host-circuit";

export async function admitInitialPassthroughRequest(args: {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
  admissionState: ResponsesAdmissionState;
  nativeHostState: PassthroughAdmissionState;
  requestState: PassthroughRequestState;
  transportState: PassthroughTransportState;
  responseEffects: PassthroughEffectsSlice;
}): Promise<Response | {
  tools: ReturnType<typeof createPassthroughToolInspection>;
  state: PassthroughDispatchState;
  hostCircuit: UpstreamHostCircuitGuard;
}> {
  const { requestContext, admissionState, nativeHostState, requestState, transportState, responseEffects } = args;
  const { config, logCtx, options } = requestContext;
  const { route } = requestState;
  const tools = createPassthroughToolInspection({ requestContext, requestState, transportState, responseEffects });
  const builtInitial = await buildInitialPassthroughRequest({ requestContext, admissionState, requestState, transportState });
  if (builtInitial instanceof Response) return builtInitial;
  const state: PassthroughDispatchState = {
    request: builtInitial,
    estimate: typeof builtInitial.usageLog?.inputTokens === "number" ? builtInitial.usageLog.inputTokens : undefined,
    lastDistributedResponse: undefined,
    currentStatus: 0,
  };
  responseEffects.refreshRequestToolAliases(state.request);
  tools.bindInitialBuiltRequest(state.request);
  tools.recordPassthroughReasoning(state.request);
  recordAdapterTier(logCtx, state.request);
  if (state.estimate !== undefined) logCtx.usageLogInputTokens = state.estimate;
  const hostCircuit = createUpstreamHostCircuitGuard({
    providerName: route.providerName, url: state.request.url, forwardAuth: route.provider.authMode === "forward",
    threshold: config.upstreamHostCircuitThreshold, state: nativeHostState,
  });
  if (nativeHostState.lease && nativeHostState.lease.key !== hostCircuit.hostKey) return formatErrorResponse(502, "upstream_error", "Provider host changed after circuit admission");
  if (options.abortSignal?.aborted) { releaseCodexAuthContextProbeLease(admissionState.authCtx); return clientCancelledResponse(); }
  const blocked = hostCircuit.admit(() => releaseCodexAuthContextProbeLease(admissionState.authCtx));
  if (blocked) return blocked;
  return { tools, state, hostCircuit };
}

export function createPassthroughReplayAndPacing(args: {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options">;
  admissionState: ResponsesAdmissionState;
  requestState: Pick<PassthroughRequestState, "parsed" | "route">;
  tools: ReturnType<typeof createPassthroughToolInspection>;
  claimAmbiguousResend: PassthroughSendBudgetState["claimAmbiguousResend"];
  getRequest: () => AdapterRequest;
}) {
  const { config, logCtx, options } = args.requestContext;
  const { parsed, route } = args.requestState;
  const { admissionState, tools, getRequest } = args;
  const replayGuard = createNativeReplayGuard({
    providerExecuted: () => isXaiResponsesDestination(route.provider) && collectProviderExecutedCallTypes(tools.clientToolAuthorizationBody).size > 0,
    parsed, currentRequest: getRequest,
  });
  const observePhysicalSend = (sent: AdapterRequest) => {
    preSend?.dispatched(sent.headers);
    if (options.comboAttempt) tools.setRecordComboSpend(captureCurrentPhysicalSendUsage());
    beginDaybreakObservation(logCtx, sent.outboundDaybreakBlue === true && isCanonicalOpenAiForwardProvider(route.provider));
  };
  const recordPhysicalSend = (next?: () => void) => replayGuard.sendHandler(() => { next?.(); observePhysicalSend(getRequest()); });
  const onWireSend = createPacingDispatchObserver(config, route, admissionState, parsed, getRequest);
  const dispatchGuard = () => isCanonicalOpenAiForwardProvider(route.provider)
    ? createPacedDispatchGuard(parsed, getRequest(), admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined;
  const ambiguousResend = () => ambiguousResendAllowanceFor(route.provider, replayGuard.isSelfContained, args.claimAmbiguousResend);
  const authorizeAmbiguousResend = ambiguousResendAuthorizer(ambiguousResend, () => safeHostLabel(getRequest().url));
  const claimRecoveryResend = (stage: RequestFailureStage): boolean => {
    const allowed = authorizeAmbiguousResend(stage);
    if (allowed) replayGuard.authorize();
    return allowed;
  };
  return {
    replayGuard, observePhysicalSend, recordPhysicalSend, onWireSend, dispatchGuard, ambiguousResend, claimRecoveryResend,
    claimPreHeaderResend: (): boolean => claimRecoveryResend("pre-header"),
  };
}

export function createPassthroughAmbiguousReplacement(env: PassthroughDispatchEnv) {
  const { requestContext: { config, options }, admissionState, requestState: { parsed, route }, transportState } = env;
  const accountRoute = () => codexPoolAccountRoute(config, admissionState.authCtx);
  return (signal: AbortSignal = env.upstream.signal): Promise<Response> => {
    const request = env.state.request;
    if (admissionState.authCtx.kind === "main" && admissionState.authCtx.mainQuotaDispatch) {
      admissionState.authCtx.mainQuotaDispatch = renewMainQuotaDispatchForAttempt(admissionState.authCtx.mainQuotaDispatch);
    }
    const accounting = env.sendAccounting();
    const report = accounting.report;
    const credentialGuard = env.dispatchGuard();
    let started = false;
    const run = () => fetchWithHeaderTimeout(
      request.url,
      applyUpstreamRecoveryInit({ method: request.method, headers: request.headers, body: request.body }, "connection-reset"),
      signal, env.sendConnectMs(), true,
      providerFetch(route.provider, options.codexWsRuntimeIdentity, {
        account: accountRoute, httpOnly: true, providerName: route.providerName, modelId: route.modelId,
        dispatchOverride: transportState.oauthDispatch(request, parsed, "passthrough"),
        onWireSend: env.onWireSend,
        onPhysicalDispatch: env.recordPhysicalSend(() => {
          transportState.noteRoutedAttemptSend(env.state.estimate, "connection-reset");
          if (report.beforeSend?.(env.reserveRetrySpend()) === false) throw new SendBudgetExhaustedError(errorDestinationLabel(request.url));
          accounting.onPhysicalDispatch?.();
          started = true;
        }),
        beforeDispatch: Object.assign((headers: Headers) => {
          if (signal.aborted) throw signal.reason;
          if (!transportState.selectionIsCurrent(transportState.requestBindings.get(request))) {
            throw new Error("Credential selection changed before pre-output stream recovery");
          }
          credentialGuard?.(headers);
        }, { finalCredentials: credentialGuard?.finalCredentials }),
      }),
      route.provider.authMode === "forward",
    );
    return (report.execute ? report.execute(run) : run()).finally(() => {
      try { if (started) report(1); }
      finally { report.close?.(); }
    });
  };
}

async function recoverStreamedFunctionOutputPreflight(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard,
  rebuildAndRefetch: PassthroughRebuildFn,
): Promise<{ kind: "none" | "continue"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { logCtx, options }, requestState: { parsed }, transportState, sendBudgetState, upstream, state: { request } } = env;
  let current = upstreamResponse;
  const recoveryContentType = current.headers.get("content-type")?.toLowerCase() ?? "";
  const candidate = current.ok && !isAutomaticReplayBlocked(current) && !!current.body
    && (recoveryContentType.includes("text/event-stream") || (!recoveryContentType && env.upstreamRequestsStream))
    && !opaqueBlobRecoveryGuard.attempted && !env.configuredTransientSendBudgetExhausted()
    && (outboundResponsesBodyCarriesEncryptedFunctionOutput(request.body) || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamCandidate(parsed, request.body)));
  if (!candidate) return { kind: "none", response: current };
  const preflightLog: RequestLogContext = { model: logCtx.model, provider: logCtx.provider };
  const preflight = await preflightComboStreamResponse(current, preflightLog, payload => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const type = (payload as { type?: unknown }).type;
    const decryptRejection = (type === "error" || type === "response.failed" || type === "response.incomplete")
      && isEncryptedFunctionOutputRejection(JSON.stringify(payload));
    if (decryptRejection) preflightLog.upstreamError = ENCRYPTED_FUNCTION_OUTPUT_REJECTION;
    return decryptRejection || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamRejection(payload, parsed, request.body, preflightLog));
  }, { allowMissingContentType: !recoveryContentType && env.upstreamRequestsStream, replayReadErrors: true });
  if (options.abortSignal?.aborted) return { kind: "return", response: env.transportFailureResponse(options.abortSignal.reason) };
  current = preflight.response;
  if (preflight.kind === "failed") {
    if (!isAutomaticReplayBlocked(current) && !env.configuredTransientSendBudgetExhausted() && !sendBudgetState.ambiguousResendSpent) {
      const streamedOpaqueRecovery = await attemptOpaqueBlobRecovery({
        response: current, outboundBody: request.body, adapterName: transportState.adapter.name,
        parsed, guard: opaqueBlobRecoveryGuard, signal: upstream.signal, preserveResponse: env.reserveRetrySpend(),
      }, rebuildAndRefetch);
      if (streamedOpaqueRecovery.kind === "failed") return { kind: "return", response: streamedOpaqueRecovery.response };
      if (streamedOpaqueRecovery.kind === "recovered") {
        resetStreamedOpaqueBlobLogContext(logCtx);
        return { kind: "continue", response: streamedOpaqueRecovery.response };
      }
    }
    logCtx.upstreamError = preflightLog.upstreamError;
    logCtx.terminalHttpStatus = preflightLog.terminalHttpStatus;
    logCtx.terminalResetAt = preflightLog.terminalResetAt;
    logCtx.terminalErrorCode = preflightLog.terminalErrorCode;
    logCtx.terminalIncompleteReason = preflightLog.terminalIncompleteReason;
    if (sendBudgetState.ambiguousResendSpent) current = await settleOperatorReplacement(current, upstream.signal);
  }
  return { kind: "none", response: current };
}

export async function recoverPassthroughOpaqueAndShape(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  guards: { opaque: OpaqueBlobRecoveryGuard; upload: AttemptSingleShotGuard; effort: AttemptSingleShotGuard },
  rebuildAndRefetch: PassthroughRebuildFn,
): Promise<{ kind: "none" | "continue"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { options }, requestState: { parsed, route }, transportState, upstream, state: { request } } = env;
  let current = upstreamResponse;
  if (!isAutomaticReplayBlocked(current) && !env.configuredTransientSendBudgetExhausted()) {
    const opaqueBlobRecovery = await attemptOpaqueBlobRecovery({
      response: current, outboundBody: request.body, adapterName: transportState.adapter.name,
      parsed, guard: guards.opaque, signal: upstream.signal, preserveResponse: env.reserveRetrySpend(),
    }, rebuildAndRefetch);
    if (opaqueBlobRecovery.kind === "failed") return { kind: "return", response: opaqueBlobRecovery.response };
    if (opaqueBlobRecovery.kind === "recovered") return { kind: "continue", response: opaqueBlobRecovery.response };
  } else if (current.status === 400 && isAutomaticReplayBlocked(current)) {
    await rememberVetoedReasoningCiphertextRejection({ response: current, outboundBody: request.body, parsed, signal: upstream.signal });
  }
  const streamed = await recoverStreamedFunctionOutputPreflight(env, current, guards.opaque, rebuildAndRefetch);
  if (streamed.kind !== "none") return streamed;
  current = streamed.response;
  if (!isAutomaticReplayBlocked(current)) {
    const upload = await attemptConsoleGoUploadRetry({
      upstreamResponse: current, guard: guards.upload, outboundUrl: request.url, signal: upstream.signal,
      checkReplayRefusalBody: true, budgetExhausted: env.configuredTransientSendBudgetExhausted,
      rebuildAndRefetch: async () => rebuildAndRefetch("console-go-upload-retry") as Promise<Response | { failed: Response }>,
    });
    if (upload.kind === "return") return { kind: "return", response: upload.response };
    if (upload.kind === "continue") return { kind: "continue", response: upload.response };
  }
  const downgrade = await attemptReasoningEffortDowngrade({
    upstreamResponse: current, guard: guards.effort, comboAttempt: options.comboAttempt,
    provider: route.provider, parsed, signal: upstream.signal, updateRawBody: true,
    budgetExhausted: env.configuredTransientSendBudgetExhausted,
    retainFailure: async () => env.reserveRetrySpend()
      ? await retainPacedRetryResponse(current, upstream.signal)
      : options.comboAttempt ? current : undefined,
    rebuildAndRefetch: async refusal => rebuildAndRefetch("reasoning-effort-downgrade", refusal) as Promise<Response | { failed: Response }>,
  });
  if (downgrade.kind === "return") return { kind: "return", response: downgrade.response };
  if (downgrade.kind === "continue") return { kind: "continue", response: downgrade.response };
  return { kind: "none", response: current };
}

export async function recoverCodexWsSocketDeath(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  hasRemainingBudget: () => boolean,
  sendAmbiguousReplacement: () => Promise<Response>,
): Promise<{ kind: "none" | "break" | "continue"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const socketDeathStage = codexWsSocketDeathStage(upstreamResponse);
  if (!socketDeathStage || env.upstream.signal.aborted || !hasRemainingBudget() || !env.claimRecoveryResend(socketDeathStage)) {
    return { kind: "none", response: upstreamResponse };
  }
  console.warn(`[upstream-retry] codex websocket died before any Responses event (${safeHostLabel(env.state.request.url)}); using one replacement over HTTP`);
  let replacement: Response | undefined, unsafeReplacement = false, replacementReset = false;
  while (!replacement) {
    try {
      replacement = await sendAmbiguousReplacement().then(env.adoptObservedResponse);
    } catch (err) {
      if (env.upstream.signal.aborted) return { kind: "return", response: env.transportFailureResponse(err) };
      replacementReset = isConnectionResetError(err);
      if (env.reserveRetrySpend() && err instanceof SendBudgetExhaustedError) return { kind: "break", response: upstreamResponse };
      if (err instanceof UnsafePhysicalReplacement) { unsafeReplacement = true; break; }
      if (isConnectionResetError(err) && hasRemainingBudget() && env.claimPreHeaderResend()) continue;
      break;
    }
  }
  if (unsafeReplacement) return { kind: "break", response: upstreamResponse };
  discardResponseBody(upstreamResponse);
  const next = replacement
    ? await settleOperatorReplacement(replacement, env.upstream.signal)
    : replayRefusalResponse(replacementReset ? { code: "connection_reset" } : undefined);
  return { kind: "continue", response: next };
}

export async function preparePassthroughRebuildRequest(
  env: PassthroughDispatchEnv,
  recovery: AttemptRecoveryKind,
  replay: PassthroughCredentialReplay | undefined,
): Promise<{ retryAdapter: ProviderAdapter; request: AdapterRequest } | { failed: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { config, logCtx, options }, requestState: { parsed, route, inboundWire, selectedForwardHeaders, translatorBudget }, transportState, upstream } = env;
  const retryAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy), config.cacheRetention,
  );
  if (!("passthrough" in retryAdapter) || !retryAdapter.passthrough) {
    upstream.abort();
    return { failed: formatErrorResponse(502, "upstream_error", "Recovery changed the provider wire unexpectedly") };
  }
  let built = env.state.request;
  try {
    if (recovery !== "console-go-upload-retry") {
      built = await retryAdapter.buildRequest(parsed, { headers: selectedForwardHeaders, providerName: route.providerName, translatorBudget });
      env.state.request = built;
    }
    env.responseEffects.refreshRequestToolAliases(built);
    if (!replay) { env.recordPassthroughReasoning(built); recordAdapterTier(logCtx, built); }
  } catch (err) {
    if (err instanceof CodexInstallationIdUnavailableError || err instanceof ContinuationReplayRequiredError) return { failed: env.transportFailureResponse(err) };
    upstream.abort();
    if (options.abortSignal?.aborted) return { failed: clientCancelledResponse() };
    return { failed: formatErrorResponse(400, "invalid_request_error", redactSecretString(err instanceof Error ? err.message : String(err))) };
  }
  const estimate = typeof built.usageLog?.inputTokens === "number" ? built.usageLog.inputTokens : undefined;
  env.state.estimate = estimate;
  env.refreshUndeclaredToolGuard(built);
  if (!replay) {
    if (estimate !== undefined) logCtx.usageLogInputTokens = estimate;
    if (!transportState.deferPhysicalAttribution) {
      logCtx.providerAdapter = retryAdapter.name;
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, retryAdapter.name, logCtx.accountLogLabel);
    }
    recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, retryAdapter.name);
  }
  const rebuiltBodyRefusal = env.refuseOversizedOutboundBody(built);
  if (rebuiltBodyRefusal) return { failed: rebuiltBodyRefusal };
  return { retryAdapter, request: built };
}

export async function runPassthroughSameTarget429Loop(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  rateLimitPolicy: ReturnType<typeof rateLimitRetryPolicyFor>,
  rateLimitState: { retries: number },
  budgetExhausted: () => boolean,
  fetchReplay: (retryFrom?: Response) => Promise<Response>,
): Promise<{ kind: "none" | "break"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { config, options }, requestState: { route }, upstream } = env;
  let current = upstreamResponse;
  while (current.status === 429 && !isAutomaticReplayBlocked(current) && rateLimitPolicy !== null
    && providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)
    && rateLimitState.retries < rateLimitPolicy.attempts && !budgetExhausted()) {
    rateLimitState.retries += 1;
    const retryAfterHeader = current.headers.get("retry-after");
    const retryFrom = env.reserveRetrySpend() ? await retainPacedRetryResponse(current, upstream.signal) : undefined;
    try {
      for await (const _ of prepareSameTarget429Wait({ body: retryFrom ? null : current.body, signal: options.abortSignal, delayMs: rateLimitRetryDelayMs(rateLimitPolicy, retryAfterHeader, Date.now()) })) { /* pre-stream */ }
    } catch { upstream.abort(); return { kind: "return", response: clientCancelledResponse() }; }
    if (options.abortSignal?.aborted || upstream.signal.aborted) { upstream.abort(); return { kind: "return", response: clientCancelledResponse() }; }
    try { current = await fetchReplay(retryFrom); }
    catch (err) { return { kind: "return", response: env.transportFailureResponse(err) }; }
    if (retryFrom && current === retryFrom) return { kind: "break", response: current };
    await hasUpstreamReplayRefusal(current, upstream.signal, { requireCompleteBody: true });
  }
  return { kind: "none", response: current };
}

export function buildPassthroughExchangeResult(
  env: PassthroughDispatchEnv,
  tools: ReturnType<typeof createPassthroughToolInspection>,
  upstreamResponse: Response,
  pool401OutcomeSettled: boolean,
) {
  const localUpstream = isLocalUpstream(env.state.request.url);
  return {
    kind: undefined,
    codexSafetyBufferingOptions: tools.codexSafetyBufferingOptions,
    imageGenCallAliases: tools.imageGenCallAliases,
    routedCustomToolNames: tools.routedCustomToolNames,
    routedCustomToolRepairNames: tools.routedCustomToolRepairNames,
    routedToolSearchNames: tools.routedToolSearchNames,
    rememberPassthroughResponse: tools.rememberPassthroughResponse,
    selfNamedNamespaceScrubAuthorization: tools.selfNamedNamespaceScrubAuthorization,
    providerExecutedCallTypes: tools.providerExecutedCallTypes,
    get request(): AdapterRequest { return env.state.request; },
    set request(value: AdapterRequest) { env.state.request = value; },
    functionRepairSchemas: tools.functionRepairSchemas,
    get outboundRequestBody(): Record<string, unknown> | undefined { return tools.getOutboundRequestScope(); },
    set outboundRequestBody(value: Record<string, unknown> | undefined) { tools.setOutboundRequestScope(value); },
    declaredWireToolNames: tools.declaredWireToolNames,
    declaredBareWireToolNames: tools.declaredBareWireToolNames,
    recoverableBareCustomWireToolNames: tools.recoverableBareCustomWireToolNames,
    declaredNamelessClientCallTypes: tools.declaredNamelessClientCallTypes,
    authorizedBareNamespaceToolAliases: tools.authorizedBareNamespaceToolAliases,
    normalizeFunctionCompletionJson: tools.normalizeFunctionCompletionJson,
    get undeclaredToolGuardActive(): boolean { return tools.getUndeclaredToolGuardActive(); },
    set undeclaredToolGuardActive(value: boolean) { tools.setUndeclaredToolGuardActive(value); },
    noteInspectedPayload: tools.noteInspectedPayload,
    rememberPassthroughResponseChecked: tools.rememberPassthroughResponseChecked,
    upstream: env.upstream,
    connectMs: resolveConnectTimeoutMs(env.requestContext.config.connectTimeoutMs, { localUpstream }),
    localUpstream,
    upstreamResponse,
    pool401OutcomeSettled,
    terminalOutcomeRecorded: env.preOutputRefusals.outcomeRecorded,
  };
}
