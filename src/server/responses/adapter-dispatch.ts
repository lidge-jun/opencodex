import { bindAnthropicRejectionResponse } from "../../adapters/anthropic-rejection-memo";
import { rejectAnthropicPerMessageEffort } from "../../adapters/anthropic/per-message-effort";
import { classifyKiroRefusal } from "../../adapters/kiro-refusal";
import { formatErrorResponse } from "../../bridge";
import { releaseCodexAuthContextProbeLease, unwrapUpstreamRetryEvidenceError } from "../../codex/auth-context";
import { cancelBodyOnAbort } from "../../lib/abort";
import { clientFacingModelText } from "../../lib/error-destination";
import { isLocalUpstream } from "../../lib/local-upstream";
import { carryReplayRefusal, isAutomaticReplayBlocked, isNonReplayableResponse, isReplayRefusalResponse, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { failoverAccountSnapshot, isGenericOAuthFailoverEnabled, quarantineKiroSuspendedAccount, rotateAntigravityAccountOnAuthRefusal, rotateGenericOAuthAccountOn429, rotateGenericOAuthAccountOnRefusal } from "../../oauth/generic-account-failover";
import { rateLimitRetryPolicyFor } from "../../providers/key-failover";
import { persistKiroAccountState } from "../../providers/kiro-account-state-disk";
import { noteKiroMonthlyRefusal } from "../../providers/kiro-usage";
import { isXaiGrokOAuth } from "../../providers/xai-privacy-mode";
import { isXaiResponsesDestination } from "../../providers/xai-transport";
import { providerStallTimeoutSec, resolveConnectTimeoutMs, resolveStallTimeoutMs } from "../../stall-timeout";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { AdmissionModelDeniedError, admissionModelDeniedResponse, projectAdmissionModelDeniedLog } from "../admission-model-scope";
import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { adapterSendBudgetRefusal } from "../workflow-refusal";
import { recoverAdapterAutoPaused, runAdapterRecoveryStepPipeline } from "./adapter-body-recovery";
import { createRetryPoolKey, createRotateAntigravityAuth, type AdapterRecoveryEnv, type RebuildAndRefetchFn } from "./adapter-credential-recovery";
import { answerAdapterLocalTerminal, formatFinalAdapterUpstreamError, mapAdapterBuildError, mapAdapterNonBudgetError, prepareAdapterFailureText } from "./adapter-failure-response";
import { buildInitialAdapterRequest, buildRetryAdapterRequest, createAdapterSendSetup, createFastDowngradeWorkflowCharger, dispatchAdapterFetchResponse, dispatchInitialGenericAdapter, dispatchRetryGenericAdapter, type AdapterDispatchRequestState, type AdapterDispatchSendBudgetState, type AdapterDispatchTransportState, type AdapterSendContext } from "./adapter-send";
import { createAnthropicThinkingRecovery } from "./anthropic-thinking-recovery";
import { isAntigravityFaultRotatable } from "./antigravity-fault-rotation";
import type { createAntigravityModelDenialRecovery } from "./antigravity-model-denial-recovery";
import { quarantineAntigravityRefusal, type captureAntigravityQuarantineTrust } from "./antigravity-validation-refusal";
import { compactReplayInputSnapshot, routedCompactLacksReadableHistory } from "./compact-readable-guard";
import { jsonContextOverflowResponse, jsonProviderContextOverflowResponse, providerContextOverflowExit, streamingContextOverflowResponse } from "./context-overflow";
import { readQuotaRefusal, recordGenericAccountRefusal } from "./core-combo-failure";
import { clientCancelledResponse, readDisplaySafeErrorText } from "./core-errors";
import { rememberVetoedReasoningCiphertextRejection, type OpaqueBlobRecoveryGuard } from "./core-opaque-recovery";
import { responsesTimeoutProvider, type ResponsesAdmissionState, type ResponsesRequestContext } from "./core-options";
import { bindRouteReasoningReplayScope, COMPACT_CONTEXT_UNAVAILABLE_MESSAGE } from "./core-replay";
import { retainAdapterFailureResponse, type createAnthropicImageRecovery } from "./image-context-recovery";
import { observeResponsesRecoveryResponse, sanitizeNonReplayableUpstreamError } from "./non-replayable-error";
import { rewriteUpstreamPolicyRefusal } from "./policy-refusal";
import { discardResponseBody, type AttemptSingleShotGuard } from "./recovery-attempt-primitives";
import type { ResponsesEffects } from "./response-effects";
import { describeUpstreamConnectFailure } from "./upstream-error";

function createRebuildAndRefetch(
  sendCtx: AdapterSendContext,
  connectMs: number,
  getUpstreamResponse: () => Response,
): RebuildAndRefetchFn {
  const { logCtx } = sendCtx.requestContext;
  const { transportState, sendBudgetState } = sendCtx;
  return async (recovery, onDispatch, preserveFailureResponse, staged, queuedScopeRefusal) => {
    const replay = staged ?? (!logCtx.activeAttempt?.sendCount || credentialRecoveryStatus(recovery) === undefined
      ? undefined : transportState.createCredentialReplayAttempt(getUpstreamResponse().status, recovery));
    let replacementAdmitted = false;
    const chargeFastDowngradeWorkflowSend = createFastDowngradeWorkflowCharger(sendBudgetState, recovery);
    const built = await buildRetryAdapterRequest(sendCtx, recovery, preserveFailureResponse, replay, (err, preserved, rec) => mapAdapterBuildError(sendCtx, err, { preserveFailureResponse: preserved, recovery: rec }));
    if ("failed" in built) return built;
    const { retryRequest, retryEstimate } = built;
    try {
      try {
        if (transportState.activeAdapter.fetchResponse) {
          return await dispatchAdapterFetchResponse(sendCtx, {
            request: retryRequest, tokenEstimate: retryEstimate, recovery, replay, onDispatch,
            onReplacementAdmitted: () => { replacementAdmitted = true; },
            onPhysicalSendExtra: chargeFastDowngradeWorkflowSend, observeRecovery: true,
          });
        }
        return await dispatchRetryGenericAdapter(sendCtx, {
          retryRequest, recovery, replay, onDispatch, preserveFailureResponse, queuedScopeRefusal,
          onReplacementAdmitted: () => { replacementAdmitted = true; }, chargeFastDowngradeWorkflowSend,
        });
      } finally {
        retryRequest.releaseBodyObservation?.();
      }
    } catch (err) {
      const mapped = mapAdapterNonBudgetError(sendCtx, err, { recovery, preserveFailureResponse, queuedScopeRefusal, replacementAdmitted });
      if (mapped) return { failed: mapped };
      if (err instanceof SendBudgetExhaustedError) {
        return { failed: adapterSendBudgetRefusal(logCtx, sendBudgetState.workflowRootId, err.message) };
      }
      const msg = describeUpstreamConnectFailure(err, connectMs);
      return { failed: formatErrorResponse(502, "upstream_error", msg) };
    }
  };
}

async function runGenericOAuthFailoverArms(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
  antigravityQuarantineTrust: ReturnType<typeof captureAntigravityQuarantineTrust>,
  antigravityFaultRotatable: (response: Response) => boolean,
): Promise<{ kind: "continue" | "break" | "none" | "return"; response: Response }> {
  const { config, logCtx, options } = env.requestContext;
  const { parsed, route, inboundWire } = env.requestState;
  const { transportState, sendBudgetState, upstream, rebuildAndRefetch } = env;
  const { applyFailoverSnapshot, invalidateSameTargetRequest, resolveSelectionAdapter } = transportState;
  // Generic OAuth account failover (#2568)
  if (route.providerName === "kiro") {
    const runKiroGenericOAuthFailoverArm = async (): Promise<{ kind: "continue" | "break" | "none" | "return"; response: Response }> => {
      while ((upstreamResponse.status === 429 || upstreamResponse.status === 400 || upstreamResponse.status === 403) && transportState.genericFailoverAccountId) {
        const refusal = classifyKiroRefusal(upstreamResponse.status, await readDisplaySafeErrorText(upstreamResponse.clone(), upstream.signal, ""));
        if (refusal.kind === "other") break;
        const sent = transportState.sentOAuthSnapshot;
        const monthlyCooldownMs = refusal.kind === "monthly_quota" && sent ? noteKiroMonthlyRefusal(sent.accountId, sent.generation, Date.now()) : undefined;
        if (monthlyCooldownMs !== undefined) persistKiroAccountState();
        if (refusal.kind === "suspended") quarantineKiroSuspendedAccount(transportState.genericFailoverAccountId, sent?.generation);
        if (transportState.genericFailovers >= transportState.genericFailoverLimit || !isGenericOAuthFailoverEnabled(config, "kiro")) break;
        const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
        const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|adapter-recovery-oauth-429`, !adapterOwnsDispatch && env.genericRefetchCountsSends());
        if (!hop.allowed) break;
        const nextAccountId = rotateGenericOAuthAccountOnRefusal(config, route.providerName, transportState.genericFailoverAccountId, refusal.kind, upstreamResponse.headers.get("retry-after"), Date.now(), route.modelId, monthlyCooldownMs);
        if (!nextAccountId) { hop.permit?.release(); break; }
        const replay = transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-account-429");
        try {
          const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
          if (!await applyFailoverSnapshot(snapshot)) { hop.permit?.release(); break; }
          transportState.genericFailovers += 1; invalidateSameTargetRequest();
          transportState.activeAdapter = resolveSelectionAdapter(resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy), config.cacheRetention);
          bindRouteReasoningReplayScope({ parsed, providerName: route.providerName, provider: route.provider, adapterName: transportState.activeAdapter.name, oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot });
          sendBudgetState.pendingHopPermit = hop.permit;
          let result: Response | { failed: Response };
          try { result = await rebuildAndRefetch("oauth-account-429", () => { if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError(); }, upstreamResponse, replay); }
          finally { sendBudgetState.pendingHopPermit = undefined; }
          if ("failed" in result && result.failed !== upstreamResponse) { hop.permit?.release(); return { kind: "return", response: result.failed }; }
          if ("failed" in result) { hop.permit?.release(); break; }
          discardResponseBody(upstreamResponse);
          upstreamResponse = result;
          env.setUpstreamResponse(upstreamResponse);
          if (isAutomaticReplayBlocked(upstreamResponse)) return { kind: "continue", response: upstreamResponse };
        } catch { hop.permit?.release(); break; }
      }
      return { kind: "none", response: upstreamResponse };
    };
    return runKiroGenericOAuthFailoverArm();
  } else {
    while (upstreamResponse.status === 429 && transportState.genericFailoverAccountId && transportState.genericFailovers < transportState.genericFailoverLimit && isGenericOAuthFailoverEnabled(config, route.providerName)) {
      const refusal = await readQuotaRefusal(upstreamResponse, options.abortSignal).catch(() => undefined);
      if (!refusal) { env.cleanupUpstreamAbort(); upstream.abort(); return { kind: "return", response: clientCancelledResponse() }; }
      upstreamResponse = refusal.response;
      env.setUpstreamResponse(upstreamResponse);
      const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
      const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|adapter-recovery-oauth-429`, !adapterOwnsDispatch && env.genericRefetchCountsSends());
      if (!hop.allowed) break;
      recordGenericAccountRefusal(route.providerName, transportState.genericFailoverAccountId, route.modelId, upstreamResponse.headers.get("retry-after"), refusal.quotaExhausted);
      const nextAccountId = rotateGenericOAuthAccountOn429(
        config,
        route.providerName,
        transportState.genericFailoverAccountId,
        upstreamResponse.headers.get("retry-after"),
        Date.now(),
        route.modelId,
      );
      if (!nextAccountId) { hop.permit?.release(); break; }
      const failedResponse = upstreamResponse;
      const refusedLabel = logCtx.accountLogLabel, refusedAccountId = transportState.genericFailoverAccountId;
      const restoreRefusedIdentity = () => {
        if (refusedLabel === undefined) delete logCtx.accountLogLabel; else logCtx.accountLogLabel = refusedLabel;
        transportState.genericFailoverAccountId = refusedAccountId;
      };
      try {
        const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
        if (!await applyFailoverSnapshot(snapshot)) { hop.permit?.release(); break; }
        invalidateSameTargetRequest();
        transportState.activeAdapter = resolveSelectionAdapter(resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy), config.cacheRetention);
        const oauthCompactBefore = options.compactionRecoveryKind === "compaction-v1" && parsed._compactionRequest === true ? compactReplayInputSnapshot(parsed) : undefined;
        bindRouteReasoningReplayScope({ parsed, providerName: route.providerName, provider: route.provider, adapterName: transportState.activeAdapter.name, oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot });
        if (oauthCompactBefore && routedCompactLacksReadableHistory({ parsed, provider: route.provider, adapterName: transportState.activeAdapter.name, beforeInput: oauthCompactBefore })) {
          hop.permit?.release(); env.cleanupUpstreamAbort(); upstream.abort();
          return { kind: "return", response: jsonProviderContextOverflowResponse(COMPACT_CONTEXT_UNAVAILABLE_MESSAGE) };
        }
        sendBudgetState.pendingHopPermit = hop.permit;
        let result: Response | { failed: Response };
        try { result = await rebuildAndRefetch("oauth-account-429", () => { if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError(); }, failedResponse); }
        finally { sendBudgetState.pendingHopPermit = undefined; }
        if ("failed" in result && result.failed !== failedResponse) {
          hop.permit?.release(); void failedResponse.body?.cancel().catch(() => {});
          return { kind: "return", response: result.failed };
        }
        if ("failed" in result) { hop.permit?.release(); restoreRefusedIdentity(); break; }
        transportState.genericFailovers += 1;
        void failedResponse.body?.cancel().catch(() => {});
        upstreamResponse = result;
        env.setUpstreamResponse(upstreamResponse);
        if (isAutomaticReplayBlocked(upstreamResponse) || antigravityFaultRotatable(upstreamResponse)) return { kind: "continue", response: upstreamResponse };
      } catch (err) {
        hop.permit?.release();
        const scopeRefusal = unwrapUpstreamRetryEvidenceError(err);
        if (!options.abortSignal?.aborted && scopeRefusal instanceof AdmissionModelDeniedError) {
          void failedResponse.body?.cancel().catch(() => {});
          env.cleanupUpstreamAbort(); upstream.abort(); releaseCodexAuthContextProbeLease(env.admissionState.authCtx);
          return { kind: "return", response: admissionModelDeniedResponse(projectAdmissionModelDeniedLog(scopeRefusal, logCtx)) };
        }
        restoreRefusedIdentity(); break;
      }
    }
    return runAntigravityVerifyQuarantineArm(env, upstreamResponse, antigravityQuarantineTrust, antigravityFaultRotatable);
  }
}

// Antigravity verify-account quarantine
async function runAntigravityVerifyQuarantineArm(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
  antigravityQuarantineTrust: ReturnType<typeof captureAntigravityQuarantineTrust>,
  antigravityFaultRotatable: (response: Response) => boolean,
): Promise<{ kind: "continue" | "break" | "none" | "return"; response: Response }> {
  const { config } = env.requestContext;
  const { parsed, route, inboundWire } = env.requestState;
  const { transportState, sendBudgetState, upstream, rebuildAndRefetch } = env;
  const { applyFailoverSnapshot, invalidateSameTargetRequest, resolveSelectionAdapter } = transportState;
  while (upstreamResponse.status === 403 && route.providerName === "google-antigravity" && transportState.genericFailoverAccountId) {
    let sent: typeof transportState.sentOAuthSnapshot;
    try {
      sent = await quarantineAntigravityRefusal(upstreamResponse, route.providerName, route.provider,
        transportState.genericFailoverAccountId, transportState.sentOAuthSnapshot, antigravityQuarantineTrust, upstream.signal);
    } catch { return { kind: "break", response: upstreamResponse }; }
    if (!sent) break;
    if (!env.antigravityPoolActivated || transportState.genericFailovers >= transportState.genericFailoverLimit) break;
    const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
    const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|adapter-recovery-oauth-verify`, !adapterOwnsDispatch && env.genericRefetchCountsSends());
    if (!hop.allowed) break;
    const nextAccountId = rotateAntigravityAccountOnAuthRefusal(env.antigravityPoolActivated, sent.accountId, sent.generation, route.modelId);
    if (!nextAccountId) { hop.permit?.release(); break; }
    const failedResponse = upstreamResponse;
    try {
      const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
      if (!await applyFailoverSnapshot(snapshot)) { hop.permit?.release(); break; }
      invalidateSameTargetRequest();
      transportState.activeAdapter = resolveSelectionAdapter(resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy), config.cacheRetention);
      bindRouteReasoningReplayScope({ parsed, providerName: route.providerName, provider: route.provider, adapterName: transportState.activeAdapter.name, oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot });
      sendBudgetState.pendingHopPermit = hop.permit;
      let result: Response | { failed: Response };
      try { result = await rebuildAndRefetch("oauth-account-403", () => { if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError(); }, failedResponse); }
      finally { sendBudgetState.pendingHopPermit = undefined; }
      if ("failed" in result) { hop.permit?.release(); return result.failed !== failedResponse ? { kind: "return", response: result.failed } : { kind: "break", response: upstreamResponse }; }
      transportState.genericFailovers += 1;
      discardResponseBody(failedResponse);
      upstreamResponse = result;
      env.setUpstreamResponse(upstreamResponse);
      if (isAutomaticReplayBlocked(upstreamResponse) || antigravityFaultRotatable(upstreamResponse)) return { kind: "continue", response: upstreamResponse };
    } catch { hop.permit?.release(); break; }
  }
  // Unknown provenance
  return { kind: "none", response: upstreamResponse };
}

async function runAdapterRecoveryLoop(args: {
  env: AdapterRecoveryEnv;
  initialResponse: Response;
  antigravityDenial: ReturnType<typeof createAntigravityModelDenialRecovery>;
  antigravityQuarantineTrust: ReturnType<typeof captureAntigravityQuarantineTrust>;
  thinkingSignatureRecovery: ReturnType<typeof createAnthropicThinkingRecovery>;
  opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard;
  imageRecovery: ReturnType<typeof createAnthropicImageRecovery> | undefined;
  rateLimitPolicy: ReturnType<typeof rateLimitRetryPolicyFor>;
  rateLimitState: { retries: number };
}): Promise<{ response: Response; returned: boolean }> {
  const { env, antigravityDenial, antigravityQuarantineTrust, thinkingSignatureRecovery, opaqueBlobRecoveryGuard, imageRecovery, rateLimitPolicy, rateLimitState } = args;
  const { config, logCtx, options } = env.requestContext;
  const { parsed, route } = env.requestState;
  const { transportState, upstream } = env;
  const rotateAntigravityAuth = createRotateAntigravityAuth(env);
  const retryPoolKey = createRetryPoolKey(env);
  const imageRetryState = { attempted: false };
  const consoleGoUploadRetryGuard: AttemptSingleShotGuard = { attempted: false };
  const oauth401State = { attempted: transportState.oauth401ReplayAttempted };
  const antigravityAuthState = { attempted: false };
  let antigravityFaultRotationAttempted = false;
  const antigravityFaultRotatable = (response: Response) => isAntigravityFaultRotatable(route.providerName, response, transportState, env.antigravityPoolActivated, antigravityFaultRotationAttempted);
  const reasoningEffortDowngradeGuard: AttemptSingleShotGuard = { attempted: false };
  const anthropicFastDowngradeGuard: AttemptSingleShotGuard = { attempted: false };
  let upstreamResponse = args.initialResponse;
  const update = (res: Response) => { upstreamResponse = res; env.setUpstreamResponse(res); };

  async function withheldFailure(response: Response) {
    try {
      const safe = await sanitizeNonReplayableUpstreamError(response, upstream.signal, {
        grokOAuthLogCtx: isXaiGrokOAuth(route.providerName, route.provider) ? logCtx : undefined,
      });
      return { response: safe, returned: true };
    } finally { env.cleanupUpstreamAbort(); }
  }

  recovery: for (;;) {
    await observeResponsesRecoveryResponse(upstreamResponse, upstream.signal);
    if (options.providerPersistent) {
      options.providerPersistent.noteFailure(upstreamResponse);
      if (isNonReplayableResponse(upstreamResponse)) return withheldFailure(upstreamResponse);
      break recovery;
    }
    await rejectAnthropicPerMessageEffort(parsed, upstreamResponse, upstream.signal);
    const modelRotation = isAutomaticReplayBlocked(upstreamResponse) ? undefined : await antigravityDenial.recover(upstreamResponse,
      transportState.replayOAuthCredentialSnapshot ?? transportState.sentOAuthSnapshot, {
        config, model: route.modelId, enabled: env.antigravityPoolActivated && transportState.activeAdapter.name === "google",
        remaining: transportState.genericFailovers < transportState.genericFailoverLimit, signal: options.abortSignal,
        rotate: id => rotateAntigravityAuth(upstreamResponse, "oauth-account-403", id),
      });
    if (modelRotation) { update(modelRotation); continue recovery; }
    const paused = await recoverAdapterAutoPaused(env, upstreamResponse);
    if (paused.kind === "return") return { response: paused.response, returned: true };
    if (paused.kind === "break") break recovery;
    if (paused.kind === "continue") { update(paused.response); continue recovery; }
    if (upstreamResponse.status === 429 && isAutomaticReplayBlocked(upstreamResponse)
      && !isReplayRefusalResponse(upstreamResponse) && transportState.genericFailoverAccountId) {
      rotateGenericOAuthAccountOn429(config, route.providerName, transportState.genericFailoverAccountId,
        upstreamResponse.headers.get("retry-after"), Date.now(), route.modelId, false);
    }
    if (upstreamResponse.status === 400 && isAutomaticReplayBlocked(upstreamResponse)) {
      await rememberVetoedReasoningCiphertextRejection({ response: upstreamResponse, outboundBody: transportState.sameTargetRequest?.body, parsed, signal: upstream.signal });
    }
    if (isNonReplayableResponse(upstreamResponse)) return withheldFailure(upstreamResponse);
    if (isAutomaticReplayBlocked(upstreamResponse)) {
      try { await quarantineAntigravityRefusal(upstreamResponse, route.providerName, route.provider,
        transportState.genericFailoverAccountId, transportState.sentOAuthSnapshot, antigravityQuarantineTrust, upstream.signal); }
      catch { /* preserve the veto */ }
      break recovery;
    }
    bindAnthropicRejectionResponse(transportState.sameTargetRequest, upstreamResponse);
    const stepOutcome = await runAdapterRecoveryStepPipeline(env, {
      upstreamResponse, thinkingSignatureRecovery, oauth401State, antigravityAuthState, antigravityFaultRotatable,
      markFaultRotated: () => { antigravityFaultRotationAttempted = true; }, rotateAntigravityAuth, retryPoolKey,
      anthropicFastDowngradeGuard, rateLimitPolicy, rateLimitState, opaqueBlobRecoveryGuard, imageRecovery,
      imageRetryState, consoleGoUploadRetryGuard, reasoningEffortDowngradeGuard,
      runGenericOAuthFailover: current => runGenericOAuthFailoverArms(env, current, antigravityQuarantineTrust, antigravityFaultRotatable),
    });
    update(stepOutcome.response);
    if (stepOutcome.kind === "return") return { response: stepOutcome.response, returned: true };
    if (stepOutcome.kind === "break") break recovery;
    if (stepOutcome.kind === "continue") continue recovery;
    break;
  }
  return { response: upstreamResponse, returned: false };
}

async function formatNonOkAdapterResponse(args: {
  upstreamResponse: Response;
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "logCtx" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: AdapterDispatchRequestState;
  transportState: AdapterDispatchTransportState;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
  antigravityDenial: ReturnType<typeof createAntigravityModelDenialRecovery>;
}): Promise<Response> {
  const { options, logCtx } = args.requestContext;
  const { translatorBudget, route, clientRequestedStream } = args.requestState;
  const prepared = await prepareAdapterFailureText(args);
  if ("response" in prepared) return prepared.response;
  const { upstreamResponse, errorText, poolUsageLimit } = prepared;
  if (upstreamResponse.status === 413) {
    if (options.clientModelLabel) projectLocalModelRefusalLog(logCtx, options.clientModelLabel);
    return carryReplayRefusal(upstreamResponse, clientRequestedStream
      ? streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), translatorBudget) : jsonContextOverflowResponse());
  }
  const providerOverflow = providerContextOverflowExit(upstreamResponse.status, errorText, clientRequestedStream, clientFacingModelText(options.clientModelLabel), translatorBudget);
  if (providerOverflow) {
    options.onCompactionRecoveryAdapterEvent?.(providerOverflow.event);
    return carryReplayRefusal(upstreamResponse, providerOverflow.response);
  }
  const policyRefusal = rewriteUpstreamPolicyRefusal({
    status: upstreamResponse.status, errorText, stream: clientRequestedStream, modelId: clientFacingModelText(options.clientModelLabel),
    destinationIsXai: isXaiResponsesDestination(route.provider), translatorBudget, turnAdmissionLease: options.turnAdmissionLease,
  });
  if (policyRefusal) return policyRefusal;
  return formatFinalAdapterUpstreamError({ ...args, upstreamResponse, errorText, poolUsageLimit });
}

/** One responsibility of the Responses request pipeline; state owners are explicit. */
export async function prepareAdapterExchange(
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "logCtx" | "req">,
  admissionState: ResponsesAdmissionState,
  requestState: AdapterDispatchRequestState,
  transportState: AdapterDispatchTransportState,
  responseEffects: Pick<ResponsesEffects, "cancelResponseCompletion" | "notifyResponseComplete" | "refreshRequestToolAliases">,
  sendBudgetState: AdapterDispatchSendBudgetState,
) {
  const { options, config, logCtx } = requestContext;
  const { parsed, route } = requestState;
  const {
    upstream, cleanupUpstreamAbort, resolveRotatedCopilotSelection, connectTimeoutMs, connectMs,
    antigravityPoolActivated, antigravityDenial, antigravityQuarantineTrust, handoffReplay, autoPauseEnabled,
    billingPoolRequest, imageRecovery, reserveCompactRetrySpend, genericRefetchCountsSends, sendCtx,
    getBillingRecoveryActive, setBillingRecoveryActive,
  } = createAdapterSendSetup(requestContext, admissionState, requestState, transportState, responseEffects, sendBudgetState);
  const localTerminal = transportState.activeAdapter.localTerminal?.(parsed);
  if (localTerminal) return answerAdapterLocalTerminal(sendCtx, localTerminal);
  const builtInitial = await buildInitialAdapterRequest(sendCtx, handoffReplay, (err, initialRequest) => mapAdapterBuildError(sendCtx, err, { initialRequest }));
  if (builtInitial instanceof Response) return builtInitial;
  const { request: builtInitialRequest, inputTokenEstimate } = builtInitial;
  transportState.sameTargetRequest = builtInitialRequest;
  transportState.sameTargetParsed = parsed;
  transportState.sameTargetToken = transportState.transportToken;
  const initialRecovery: AttemptRecoveryKind | undefined = route.providerName === "github-copilot"
    ? sendBudgetState.pendingHopPermit?.sendClass === "auth-recovery" ? "oauth-account-429"
      : transportState.oauth401ReplayAttempted ? "oauth-401" : undefined
    : undefined;
  let upstreamResponse: Response;
  try {
    upstreamResponse = transportState.activeAdapter.fetchResponse
      ? await dispatchAdapterFetchResponse(sendCtx, { request: builtInitialRequest, tokenEstimate: inputTokenEstimate, recovery: initialRecovery, replay: handoffReplay })
      : await dispatchInitialGenericAdapter(sendCtx, { builtInitialRequest, handoffReplay, initialRecovery, autoPauseEnabled, imageRecovery });
  } catch (err) {
    const mapped = mapAdapterNonBudgetError(sendCtx, err);
    if (mapped) return mapped;
    if (err instanceof SendBudgetExhaustedError) {
      return adapterSendBudgetRefusal(logCtx, sendBudgetState.workflowRootId, err.message);
    }
    const msg = describeUpstreamConnectFailure(err, connectMs);
    return formatErrorResponse(502, "upstream_error", msg);
  } finally {
    builtInitialRequest.releaseBodyObservation?.();
  }
  const rateLimitPolicy = rateLimitRetryPolicyFor(route.provider);
  const rateLimitState = { retries: 0 };
  const opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard = { attempted: false };
  const thinkingSignatureRecovery = createAnthropicThinkingRecovery(parsed, upstream.signal, opaqueBlobRecoveryGuard, () => !sendBudgetState.sendBudgetExhausted(), logCtx);
  const rebuildAndRefetch = createRebuildAndRefetch(sendCtx, connectMs, () => upstreamResponse);
  const refetchThinkingSignature = () => { transportState.invalidateSameTargetRequest(); return rebuildAndRefetch("opaque-blob-rejection"); };
  if (!upstreamResponse.ok) {
    const env: AdapterRecoveryEnv = {
      requestContext, admissionState, requestState, transportState, responseEffects, sendBudgetState, upstream, cleanupUpstreamAbort,
      antigravityPoolActivated, billingPoolRequest, getBillingRecoveryActive, setBillingRecoveryActive,
      genericRefetchCountsSends, reserveCompactRetrySpend, resolveRotatedCopilotSelection,
      retainFailureResponse: async response => { upstreamResponse = (await retainAdapterFailureResponse(response, upstream.signal)).response; return upstreamResponse; },
      setUpstreamResponse: res => { upstreamResponse = res; },
      rebuildAndRefetch,
    };
    const recovered = await runAdapterRecoveryLoop({
      env, initialResponse: upstreamResponse, antigravityDenial, antigravityQuarantineTrust, thinkingSignatureRecovery,
      opaqueBlobRecoveryGuard, imageRecovery, rateLimitPolicy, rateLimitState,
    });
    if (recovered.returned) return recovered.response;
    upstreamResponse = recovered.response;
    if (!upstreamResponse.ok) {
      return formatNonOkAdapterResponse({ upstreamResponse, requestContext, admissionState, requestState, transportState, upstream, cleanupUpstreamAbort, antigravityDenial });
    }
  }
  bindAnthropicRejectionResponse(transportState.sameTargetRequest, upstreamResponse);
  cancelBodyOnAbort(upstreamResponse.body, upstream.signal);
  return {
    upstream, cleanupUpstreamAbort,
    get connectMs() { return resolveConnectTimeoutMs(connectTimeoutMs(), { localUpstream: this.localUpstream }); },
    get stallTimeoutMs() { return resolveStallTimeoutMs(providerStallTimeoutSec(config, responsesTimeoutProvider(options, route.provider)), { localUpstream: this.localUpstream }); },
    get localUpstream() { return isLocalUpstream(transportState.sameTargetRequest?.url ?? route.provider.baseUrl); },
    upstreamResponse, thinkingSignatureRecovery, refetchThinkingSignature, rateLimitPolicy,
    get rateLimitRetries(): number { return rateLimitState.retries; },
    set rateLimitRetries(value: number) { rateLimitState.retries = value; },
  };
}

export type AdapterExchange = Exclude<Awaited<ReturnType<typeof prepareAdapterExchange>>, Response>;
