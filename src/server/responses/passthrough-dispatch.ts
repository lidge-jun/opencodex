import type { AdapterRequest } from "../../adapters/base";
import { formatErrorResponse } from "../../bridge";
import { releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { markProxyError } from "../../lib/client-error-body";
import { isLocalUpstream } from "../../lib/local-upstream";
import { createProviderOfflineResendWait } from "../../lib/offline-resend";
import { applyUpstreamRecoveryInit, errorDestinationLabel, fetchWithTransientRetry, hasUpstreamReplayRefusal, isAutomaticReplayBlocked, isNonReplayableResponse, isReplayRefusalResponse, refetchAfterProtocolSafeReset, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { failoverAccountSnapshot, hasEligibleGenericOAuthFailoverTarget, isGenericOAuthFailoverEnabled, rotateGenericOAuthAccountOn429 } from "../../oauth/generic-account-failover";
import { rateLimitRetryPolicyFor, transientRetryPolicyFor } from "../../providers/key-failover";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isXaiGrokOAuth } from "../../providers/xai-privacy-mode";
import { resolveProviderTransport } from "../../providers/xai-transport";
import { classifyPoolRecoveryDispatch } from "../../routing/probe-lease";
import { resolveConnectTimeoutMs } from "../../stall-timeout";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { resolveContextPrincipal } from "../auth-cors";
import { noteAttemptRecoveryWithheld } from "../request-log";
import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import { unboundPoolSpendRefusalResponse } from "../workflow-refusal";
import { isCodexDaybreakAlias } from "./codex-daybreak-wire";
import { CodexWsCooldownTurn } from "./codex-ws-cooldown";
import { capturePhysicalSendRecovery, codexWsReceiptMode } from "./codex-ws-send-accounting";
import { isCodexWsUpstreamResponse } from "./codex-ws-wire";
import { notePool401, readPool401 } from "./core-auth";
import { CODEX_POOL_TRAVERSAL_ADMISSION_MS, codexPoolAccountRoute, codexWsQuotaObserver, PoolPreOutputRefusals, subscriptionPreOutputRefusalHold, usesCodexForwardPoolAuth } from "./core-codex-account";
import { linkAbortSignal } from "./core-lifetime";
import type { OpaqueBlobRecoveryGuard } from "./core-opaque-recovery";
import type { PassthroughAdmissionState, ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { physicalSendAccounting } from "./deferred-send-reporter";
import { codexWsAdmittedCaller, fetchWithHeaderTimeout, providerFetch, safeHostLabel } from "./fetch-helpers";
import { createNativeContinuationDispatch } from "./native-continuation-send";
import { nativeResponseControlEligible } from "./native-response-control";
import { projectXaiResetRefusal } from "./non-replayable-error";
import { guardPassthroughCompletion, isResetReplacementStream, selectPassthroughResetResponse } from "./passthrough-completion";
import { isOpenAiFlexCapacityResponse, rotatePassthroughKeyOn429 } from "./passthrough-key-rotation";
import { adoptCodexWsStage } from "./passthrough-observations";
import { admitInitialPassthroughRequest, buildPassthroughExchangeResult, createPassthroughAmbiguousReplacement, createPassthroughReplayAndPacing, preparePassthroughRebuildRequest, recoverCodexWsSocketDeath, recoverPassthroughOpaqueAndShape, runPassthroughSameTarget429Loop } from "./passthrough-reset-recovery";
import { mapPassthroughNonBudgetFailure, recoverPassthroughCodex401, recoverPassthroughOAuth401, refuseOversizedPassthroughBody, runPassthroughPoolRotation, type PassthroughAdapterHandoff, type PassthroughCredentialReplay, type PassthroughDispatchEnv, type PassthroughEffectsSlice, type PassthroughRebuildFn, type PassthroughRequestState, type PassthroughSendBudgetState, type PassthroughTransportState } from "./passthrough-send-recovery";
import { createPassthroughHandoffHelpers, runPassthroughAutoPauseRecovery } from "./passthrough-tool-inspection";
import { discardResponseBody, type AttemptSingleShotGuard } from "./recovery-attempt-primitives";
import { transientSendCapFor } from "./request-send-budget";

export type { PassthroughAdapterHandoff } from "./passthrough-send-recovery";

function createPassthroughNativeTransport(env: PassthroughDispatchEnv, codexWsCaller: ReturnType<typeof codexWsAdmittedCaller>) {
  const { requestContext: { config, logCtx, options }, admissionState, requestState: { route, parsed }, transportState, responseEffects, sendBudgetState, upstream, state, transientSendAttempts } = env;
  const { remainingTransientSendBudget } = sendBudgetState;
  const accountRoute = () => codexPoolAccountRoute(config, admissionState.authCtx);
  const onContinuationDispatch = createNativeContinuationDispatch(sendBudgetState, logCtx);
  const eligibleNativeControl = () => nativeResponseControlEligible(route.provider, options.nativeControl)
    && options.inboundTransport === "websocket" && !options.comboAttempt && responseEffects.plaintextV2AgentMessageToolNames.size === 0
    ? options.nativeControl : undefined;

  const buildNativeExecutor = (opts: {
    onPhysicalDispatch: () => void;
    onRecoveryPhysicalDispatch: () => void;
    replayOverride?: boolean;
    preOutputRefusalHold?: ReturnType<typeof subscriptionPreOutputRefusalHold>;
  }) => providerFetch(route.provider, options.codexWsRuntimeIdentity, {
    account: accountRoute, codexWsCooldown: env.codexWsCooldown, httpOnly: env.canonicalBufferedJson, codexWsCaller,
    captureCodexWsRecovery: capturePhysicalSendRecovery,
    onRecoveryPhysicalDispatch: opts.onRecoveryPhysicalDispatch,
    nativeControl: eligibleNativeControl(),
    dispatchOverride: transportState.oauthDispatch(state.request, parsed, "passthrough", opts.replayOverride),
    providerName: route.providerName, modelId: route.modelId, onWireSend: env.onWireSend,
    onPhysicalDispatch: opts.onPhysicalDispatch,
    onContinuationDispatch,
    accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
    onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
    beforeDispatch: env.dispatchGuard(),
    ...(opts.preOutputRefusalHold ? { preOutputRefusalHold: opts.preOutputRefusalHold } : {}),
  });
  const fetchNativeLeg = (recovery: Parameters<typeof applyUpstreamRecoveryInit>[1], executor: ReturnType<typeof buildNativeExecutor>) =>
    fetchWithHeaderTimeout(
      state.request.url,
      applyUpstreamRecoveryInit({ method: state.request.method, headers: state.request.headers, body: state.request.body }, recovery),
      upstream.signal, env.sendConnectMs(), env.upstreamRequestsStream, executor, route.provider.authMode === "forward",
    ).then(env.adoptObservedResponse);

  const fetchCredentialReplay = (commit: PassthroughCredentialReplay, adapter: string, notify?: () => void, retryFrom?: Response) => {
    const accounting = env.sendAccounting();
    return fetchWithTransientRetry(
      recovery => fetchNativeLeg(recovery, buildNativeExecutor({
        replayOverride: true,
        onRecoveryPhysicalDispatch: env.recordPhysicalSend(() => commit(state.request, adapter)),
        onPhysicalDispatch: env.recordPhysicalSend(() => {
          upstream.signal.throwIfAborted(); accounting.onPhysicalDispatch?.(); notify?.();
          commit(state.request, adapter, recovery);
          state.estimate = state.request.usageLog?.inputTokens;
        }),
      })),
      {
        abortSignal: upstream.signal, label: safeHostLabel(state.request.url), destination: errorDestinationLabel(state.request.url),
        attempts: remainingTransientSendBudget(transientSendAttempts()),
        overloadBackoff: env.overloadBackoff(), reserveRetrySpend: env.reserveRetrySpend, retryFrom,
        onSendsConsumed: accounting.report, claimAmbiguousResend: env.claimPreHeaderResend,
      },
    );
  };
  const fetchSameTarget429Replay = (retryFrom?: Response) => {
    const failoverAccounting = env.sendAccounting();
    return fetchWithTransientRetry(
      recovery => {
        transportState.noteRoutedAttemptSend(state.estimate, recovery ?? "rate-limit-429");
        return fetchNativeLeg(recovery, buildNativeExecutor({
          onPhysicalDispatch: env.recordPhysicalSend(failoverAccounting.onPhysicalDispatch),
          onRecoveryPhysicalDispatch: env.recordPhysicalSend(),
        }));
      },
      {
        abortSignal: upstream.signal, label: safeHostLabel(state.request.url), destination: errorDestinationLabel(state.request.url),
        attempts: remainingTransientSendBudget(transientSendAttempts()),
        overloadBackoff: env.overloadBackoff(), reserveRetrySpend: env.reserveRetrySpend, retryFrom,
        onSendsConsumed: failoverAccounting.report, claimAmbiguousResend: env.claimPreHeaderResend,
      },
    );
  };
  return { buildNativeExecutor, fetchNativeLeg, fetchCredentialReplay, fetchSameTarget429Replay };
}

function createPassthroughRebuildFetcher(env: PassthroughDispatchEnv, nativeTransport: ReturnType<typeof createPassthroughNativeTransport>): PassthroughRebuildFn {
  const { requestState: { route }, transportState, sendBudgetState: { recoverySendAllowance, recoveryClassFor }, upstream, state, transientSendAttempts } = env;
  return async (recovery: AttemptRecoveryKind, preserveFailureResponse?: Response, staged?: PassthroughCredentialReplay) => {
    const replay = staged ?? (credentialRecoveryStatus(recovery) === undefined ? undefined : transportState.createCredentialReplayAttempt(state.currentStatus, recovery));
    const prepared = await preparePassthroughRebuildRequest(env, recovery, replay);
    if ("failed" in prepared) return prepared;
    const allowance = recoverySendAllowance(
      transientSendAttempts(),
      recoveryClassFor(recovery),
      `${route.providerName}|${route.modelId}|${recovery}`,
      { allowFinalRecoveryReserve: env.transientSendPolicy() === null && !env.reserveRetrySpend() },
    );
    if (recovery === "empty-completion") allowance.attempts = Math.min(1, allowance.attempts);
    if (preserveFailureResponse && allowance.attempts < 1) { state.request.releaseBodyObservation?.(); return { failed: preserveFailureResponse }; }
    const recoveryAccounting = env.sendAccounting(allowance.permit);
    try {
      return await fetchWithTransientRetry(
        innerRecovery => {
          if (!recoveryAccounting.onPhysicalDispatch && allowance.permit && !allowance.permit.use()) {
            throw new SendBudgetExhaustedError(errorDestinationLabel(state.request.url));
          }
          if (!replay) transportState.noteRoutedAttemptSend(state.estimate, innerRecovery ?? recovery);
          return nativeTransport.fetchNativeLeg(innerRecovery, nativeTransport.buildNativeExecutor({
            replayOverride: Boolean(replay),
            onRecoveryPhysicalDispatch: env.recordPhysicalSend(),
            onPhysicalDispatch: env.recordPhysicalSend(() => { recoveryAccounting.onPhysicalDispatch?.(); replay?.(state.request, prepared.retryAdapter.name, innerRecovery); }),
          }));
        },
        {
          abortSignal: upstream.signal, label: safeHostLabel(state.request.url), destination: errorDestinationLabel(state.request.url),
          attempts: allowance.attempts, overloadBackoff: env.overloadBackoff(), reserveRetrySpend: env.reserveRetrySpend,
          retryFrom: env.reserveRetrySpend() ? preserveFailureResponse : undefined,
          onSendsConsumed: recoveryAccounting.report, claimAmbiguousResend: recovery === "empty-completion" ? undefined : env.claimPreHeaderResend,
        },
      );
    } catch (err) {
      return { failed: env.transportFailureResponse(err, replay) };
    } finally {
      allowance.permit?.release();
      state.request.releaseBodyObservation?.();
    }
  };
}

async function runPassthroughGenericOAuth429(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  rebuildAndRefetch: PassthroughRebuildFn,
): Promise<{ kind: "none" | "continue"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { config, logCtx }, requestState: { route, parsed, inboundWire }, transportState, sendBudgetState } = env;
  if (upstreamResponse.status === 429 && !isReplayRefusalResponse(upstreamResponse)
    && isAutomaticReplayBlocked(upstreamResponse) && transportState.genericFailoverAccountId) {
    rotateGenericOAuthAccountOn429(config, route.providerName, transportState.genericFailoverAccountId,
      upstreamResponse.headers.get("retry-after"), Date.now(), route.modelId, false);
  }
  // Native Responses returns before the generic adapter's OAuth rotation loop.
  if (upstreamResponse.status === 429 && !isAutomaticReplayBlocked(upstreamResponse) && transportState.genericFailoverAccountId
    && transportState.genericFailovers < transportState.genericFailoverLimit && isGenericOAuthFailoverEnabled(config, route.providerName)) {
    const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|oauth-account-429`, true);
    if (hop.allowed) {
      let transferred = false;
      try {
        const nextAccountId = rotateGenericOAuthAccountOn429(
          config, route.providerName, transportState.genericFailoverAccountId,
          upstreamResponse.headers.get("retry-after"),
          Date.now(),
          route.modelId,
        );
        const commit = nextAccountId ? transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-account-429") : undefined;
        const snapshot = nextAccountId ? await failoverAccountSnapshot(route.providerName, nextAccountId).catch(() => undefined) : undefined;
        if (!snapshot || !(await transportState.applyFailoverSnapshot(snapshot))) return { kind: "none", response: upstreamResponse };
        transportState.genericFailovers += 1;
        route.provider = resolveProviderTransport(route.providerName, route.provider, parsed.options.promptCacheKey, transportState.sentOAuthSnapshot?.apiBaseUrl);
        const rotatedAdapter = transportState.resolveSelectionAdapter(resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy), config.cacheRetention);
        env.bindRefreshedAdapter(rotatedAdapter, false);
        discardResponseBody(upstreamResponse);
        sendBudgetState.pendingHopPermit = hop.permit;
        if (route.providerName === "github-copilot" && rotatedAdapter.name === "openai-chat") transferred = true;
        if (transferred) return { kind: "return", response: env.handoffToChat(rotatedAdapter, commit) };
        const result = await rebuildAndRefetch("oauth-account-429", undefined, commit);
        sendBudgetState.pendingHopPermit = undefined;
        if ("failed" in result) return { kind: "return", response: result.failed };
        return { kind: "continue", response: result };
      } catch (err) {
        discardResponseBody(upstreamResponse);
        return { kind: "return", response: env.transportFailureResponse(err) };
      } finally {
        if (!transferred && sendBudgetState.pendingHopPermit === hop.permit) sendBudgetState.pendingHopPermit = undefined;
        if (!transferred) hop.permit?.release();
      }
    } else {
      if (hasEligibleGenericOAuthFailoverTarget(
        route.providerName, transportState.genericFailoverAccountId, Date.now(), route.modelId,
      )) noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
    }
  }
  return { kind: "none", response: upstreamResponse };
}

async function maybeRecoverPassthroughProtocolReset(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  selfContained: boolean,
  sendAmbiguousReplacement: (signal?: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const { requestContext: { config, logCtx, options }, admissionState, requestState: { route }, sendBudgetState: { remainingTransientSendBudget }, upstream, state: { request }, upstreamRequestsStream, canonicalBufferedJson, transientSendAttempts } = env;
  const streamRecoveryContentType = upstreamResponse.headers.get("content-type")?.toLowerCase() ?? "";
  const candidate = upstreamResponse.ok && !!upstreamResponse.body && !isAutomaticReplayBlocked(upstreamResponse)
    && !isCodexWsUpstreamResponse(upstreamResponse) && !(options.nativeControl && options.inboundTransport === "websocket")
    && selfContained && remainingTransientSendBudget(transientSendAttempts()) > 0
    && (streamRecoveryContentType.includes("text/event-stream") || (!streamRecoveryContentType && upstreamRequestsStream));
  if (!candidate) return upstreamResponse;
  const grokOAuthLogCtx = isXaiGrokOAuth(route.providerName, route.provider) ? logCtx : undefined;
  return selectPassthroughResetResponse(
    upstreamResponse, admissionState, { model: logCtx.model, provider: logCtx.provider },
    (error, stage, signal, accepts) => refetchAfterProtocolSafeReset(
      (signal = upstream.signal) => sendAmbiguousReplacement(signal).then(env.adoptObservedResponse),
      error,
      {
        abortSignal: AbortSignal.any([upstream.signal, signal]),
        label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url),
        attempts: remainingTransientSendBudget(transientSendAttempts()),
        authorize: () => env.claimRecoveryResend(stage),
        acceptTerminalRefusal: true,
        projectTerminalRefusal: grokOAuthLogCtx ? candidate => projectXaiResetRefusal(candidate, signal, grokOAuthLogCtx) : undefined,
        acceptResponse: candidate => accepts(candidate) && isResetReplacementStream(candidate, upstreamRequestsStream),
      },
    ),
    {
      request, config, signal: upstream.signal, allowMissingContentType: !streamRecoveryContentType && upstreamRequestsStream,
      grokOAuthLogCtx, delivery: canonicalBufferedJson ? "buffered-json" : options.comboAttempt ? "combo-child" : "direct-stream",
    },
  );
}

async function runPassthroughRecoveryLoop(
  env: PassthroughDispatchEnv,
  initialResponse: Response,
  nativeTransport: ReturnType<typeof createPassthroughNativeTransport>,
  rebuildAndRefetch: PassthroughRebuildFn,
  isSelfContained: () => boolean,
  sendAmbiguousReplacement: (signal?: AbortSignal) => Promise<Response>,
): Promise<{ upstreamResponse: Response; pool401OutcomeSettled: boolean } | { returned: Response | PassthroughAdapterHandoff }> {
  const { requestContext, admissionState, requestState, transportState, sendBudgetState, upstream, state, transientSendAttempts } = env;
  const { route, parsed } = requestState;
  const { remainingTransientSendBudget, sendBudgetExhausted, compactHandoffSendCeiling } = sendBudgetState;
  const poolTraversal: Parameters<typeof import("./core-codex-account").rotateCodexPoolOnRefusals>[0]["traversal"] = {
    visited: new Set<string>(), identities: [], deadline: Date.now() + CODEX_POOL_TRAVERSAL_ADMISSION_MS,
  };
  const guards = { opaque: { attempted: false } as OpaqueBlobRecoveryGuard, upload: { attempted: false } as AttemptSingleShotGuard, effort: { attempted: false } as AttemptSingleShotGuard };
  const oauth401State = { attempted: transportState.oauth401ReplayAttempted };
  const codex401State = { kind: null as "main" | "stored" | null, pool401OutcomeSettled: false };
  const rateLimitPolicy = rateLimitRetryPolicyFor(route.provider);
  const rateLimitState = { retries: 0 };
  let upstreamResponse = initialResponse;
  const setUpstream = (res: Response): void => { upstreamResponse = res; state.currentStatus = res.status; };

  passthroughRecovery: for (;;) {
    setUpstream(upstreamResponse);
    await hasUpstreamReplayRefusal(upstreamResponse, upstream.signal, { requireCompleteBody: true });
    if (!isAutomaticReplayBlocked(upstreamResponse) && wasAccountAutoPaused(upstreamResponse) && route.provider.authMode !== "forward") {
      const paused = await runPassthroughAutoPauseRecovery(env, upstreamResponse, rebuildAndRefetch);
      if (paused.kind === "return") return { returned: paused.response };
      if (paused.kind === "break") break passthroughRecovery;
      setUpstream(paused.response); continue passthroughRecovery;
    }
    const canReplay401 = (env.transientSendPolicy() === null && sendBudgetState.adapterSendBudget?.explicitSendCeiling === undefined) || remainingTransientSendBudget(transientSendAttempts()) > 0;
    const codex401 = await recoverPassthroughCodex401(env, upstreamResponse, canReplay401, codex401State, nativeTransport.fetchCredentialReplay);
    if (codex401.kind === "return") return { returned: codex401.response };
    setUpstream(codex401.response);
    if (codex401.kind === "break") break passthroughRecovery;
    if (codex401.kind === "continue") continue passthroughRecovery;
    if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) await readPool401(admissionState.authCtx, upstreamResponse, upstream.signal);
    if (codex401State.kind !== null && upstreamResponse.status === 401 && !wasPermanentAccountRefusal(upstreamResponse)) break;

    const oauth401 = await recoverPassthroughOAuth401(env, upstreamResponse, oauth401State, () => sendBudgetExhausted(transientSendAttempts()), nativeTransport.fetchCredentialReplay);
    if (oauth401.kind === "return") return { returned: oauth401.response };
    setUpstream(oauth401.response);
    if (oauth401State.attempted) await hasUpstreamReplayRefusal(upstreamResponse, upstream.signal, { requireCompleteBody: true });

    const generic429 = await runPassthroughGenericOAuth429(env, upstreamResponse, rebuildAndRefetch);
    if (generic429.kind === "return") return { returned: generic429.response };
    if (generic429.kind === "continue") { setUpstream(generic429.response); continue passthroughRecovery; }

    const sameTarget = await runPassthroughSameTarget429Loop(env, upstreamResponse, rateLimitPolicy, rateLimitState, () => sendBudgetExhausted(transientSendAttempts()), nativeTransport.fetchSameTarget429Replay);
    if (sameTarget.kind === "return") return { returned: sameTarget.response };
    setUpstream(sameTarget.response);
    if (sameTarget.kind === "break") break passthroughRecovery;
    if (upstreamResponse.status === 429 && state.request.tierLog?.outcome.firstPartyOpenAiFlexModel && await isOpenAiFlexCapacityResponse(upstreamResponse, upstream.signal)) break passthroughRecovery;

    const keyRotation = await rotatePassthroughKeyOn429({
      config: requestContext.config, route, parsed, response: upstreamResponse, adapterName: transportState.adapter.name, signal: upstream.signal,
      onResponseReplaced: next => setUpstream(next), budgetSpent: () => sendBudgetExhausted(transientSendAttempts()),
      refetch: () => rebuildAndRefetch("key-429"),
    });
    if (keyRotation) { if ("failed" in keyRotation) return { returned: keyRotation.failed }; setUpstream(keyRotation); continue passthroughRecovery; }

    const poolResult = await runPassthroughPoolRotation(env, upstreamResponse, poolTraversal, codex401State.kind,
      () => env.transientSendPolicy() ? transientSendAttempts() : compactHandoffSendCeiling === undefined ? undefined : Math.max(0, compactHandoffSendCeiling - sendBudgetState.sendsUsed));
    if ("returned" in poolResult) return { returned: poolResult.returned };
    setUpstream(poolResult.response);

    const shape = await recoverPassthroughOpaqueAndShape(env, upstreamResponse, guards, rebuildAndRefetch);
    if (shape.kind === "return") return { returned: shape.response };
    setUpstream(shape.response);
    if (shape.kind === "continue") continue passthroughRecovery;

    const wsDeath = await recoverCodexWsSocketDeath(env, upstreamResponse, () => remainingTransientSendBudget(transientSendAttempts()) > 0, sendAmbiguousReplacement);
    if (wsDeath.kind === "return") return { returned: wsDeath.response };
    setUpstream(wsDeath.response);
    if (wsDeath.kind === "break") break passthroughRecovery;
    if (wsDeath.kind === "continue") continue passthroughRecovery;

    setUpstream(await maybeRecoverPassthroughProtocolReset(env, upstreamResponse, isSelfContained(), sendAmbiguousReplacement));
    break;
  }
  return { upstreamResponse, pool401OutcomeSettled: codex401State.pool401OutcomeSettled };
}

/** Prepares and recovers one native Responses exchange before client commitment. */
export async function preparePassthroughExchange(
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">,
  admissionState: ResponsesAdmissionState,
  nativeHostState: PassthroughAdmissionState,
  requestState: PassthroughRequestState,
  transportState: PassthroughTransportState,
  responseEffects: PassthroughEffectsSlice,
  sendBudgetState: PassthroughSendBudgetState,
) {
  const { config, logCtx, options, req } = requestContext;
  const { route, parsed, clientRequestedStream } = requestState;
  const { transientSendReporter, claimAmbiguousResend, compactHandoffSendCeiling } = sendBudgetState;
  const codexWsCaller = codexWsAdmittedCaller(options.replayPrincipal, () => resolveContextPrincipal(req, config, options.admission));
  const admitted = await admitInitialPassthroughRequest({ requestContext, admissionState, nativeHostState, requestState, transportState, responseEffects });
  if (admitted instanceof Response) return admitted;
  const { tools, state, hostCircuit } = admitted;

  const upstream = new AbortController();
  const cleanupUpstreamAbort = linkAbortSignal(upstream, options.abortSignal ?? req.signal);
  const connectMs = resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(route.provider.baseUrl) });
  const transientSendPolicy = () => transientRetryPolicyFor(route.provider);
  const overloadBackoff = () => options.comboAttempt ? undefined : transientSendPolicy()?.overloadBackoff;
  const reserveRetrySpend = () => sendBudgetState.adapterSendBudget?.spendEnforced === true
    && (compactHandoffSendCeiling !== undefined || isCanonicalOpenAiForwardProvider(route.provider) && transientSendPolicy() !== null);
  const transientSendAttempts = (): number => transientSendCapFor(
    transientSendPolicy()?.attempts,
    sendBudgetState.targetSendsUsed,
  );
  const pacing = createPassthroughReplayAndPacing({ requestContext, admissionState, requestState, tools, claimAmbiguousResend, getRequest: () => state.request });
  const { recordPhysicalSend } = pacing;
  const sendAccounting = (permit?: Parameters<typeof transientSendReporter>[0]) => physicalSendAccounting(
    transientSendReporter(permit),
    (route.providerName === "github-copilot" && route.provider.authMode !== "forward")
      || ((state.request.outboundDaybreakBlue || isCodexDaybreakAlias(route.modelId)) && isCanonicalOpenAiForwardProvider(route.provider))
      ? { permit, destination: () => errorDestinationLabel(state.request.url) } : undefined,
  );
  const { bindRefreshedAdapter, handoffToChat } = createPassthroughHandoffHelpers({ requestContext, requestState, transportState, upstream, cleanupUpstreamAbort });
  const preOutputRefusals = new PoolPreOutputRefusals();
  const env: PassthroughDispatchEnv = {
    requestContext, admissionState, requestState, transportState, responseEffects, sendBudgetState, hostCircuit,
    codexWsCooldown: new CodexWsCooldownTurn(codexWsCaller), upstream, cleanupUpstreamAbort, connectMs,
    sendConnectMs: () => route.provider.authMode === "forward" ? resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(state.request.url) }) : 0,
    upstreamRequestsStream: parsed.stream === true || isCanonicalOpenAiForwardProvider(route.provider),
    canonicalBufferedJson: clientRequestedStream !== true && isCanonicalOpenAiForwardProvider(route.provider),
    state, preOutputRefusals,
    preOutputRefusalHold: () => subscriptionPreOutputRefusalHold(admissionState.authCtx, route.provider, connectMs, options.comboAttempt),
    transientSendPolicy, transientSendAttempts, configuredTransientSendBudgetExhausted: () => transientSendPolicy() !== null && transientSendAttempts() === 0,
    overloadBackoff, reserveRetrySpend, sendAccounting,
    adoptObservedResponse: response => {
      if (!isNonReplayableResponse(response)) state.lastDistributedResponse = response.status === 401 || response.status === 429 ? response : undefined;
      hostCircuit.settle();
      if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) notePool401(admissionState.authCtx, response);
      adoptCodexWsStage(response, logCtx);
      return response;
    },
    onWireSend: pacing.onWireSend, recordPhysicalSend, dispatchGuard: pacing.dispatchGuard,
    claimRecoveryResend: pacing.claimRecoveryResend, claimPreHeaderResend: pacing.claimPreHeaderResend,
    recordReplayAndPhysicalSend: (retryRequest, body) => { pacing.replayGuard.record(retryRequest, body); pacing.observePhysicalSend(retryRequest); },
    refreshUndeclaredToolGuard: tools.refreshUndeclaredToolGuard, recordPassthroughReasoning: tools.recordPassthroughReasoning,
    refuseOversizedOutboundBody: (builtRequest: AdapterRequest, refusalAuthCtx = admissionState.authCtx) =>
      refuseOversizedPassthroughBody(requestContext, requestState, upstream, hostCircuit, builtRequest, refusalAuthCtx),
    bindRefreshedAdapter, handoffToChat,
    transportFailureResponse: (err, replay) => {
      cleanupUpstreamAbort(); upstream.abort();
      if (err instanceof SendBudgetExhaustedError) {
        logCtx.terminalSource = "synthetic"; hostCircuit.release(); releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return unboundPoolSpendRefusalResponse(logCtx) ?? markProxyError(formatErrorResponse(429, "request_send_budget_exhausted", err.message));
      }
      return mapPassthroughNonBudgetFailure(env, err, replay);
    },
  };
  const initialBodyRefusal = env.refuseOversizedOutboundBody(state.request);
  if (initialBodyRefusal) return initialBodyRefusal;
  const initialAccounting = codexWsReceiptMode(sendBudgetState.adapterSendBudget, Boolean(options.comboInitialSend))
    ? { report: transientSendReporter(undefined, true), onPhysicalDispatch: sendBudgetState.noteInitialDispatch }
    : sendAccounting();
  const nativeTransport = createPassthroughNativeTransport(env, codexWsCaller);
  const sendAmbiguousReplacement = createPassthroughAmbiguousReplacement(env);

  let initialResponse: Response;
  try {
    initialResponse = await fetchWithTransientRetry(
      recovery => {
        if (recovery === undefined) classifyPoolRecoveryDispatch("initial");
        transportState.noteRoutedAttemptSend(state.estimate, recovery);
        return nativeTransport.fetchNativeLeg(recovery, nativeTransport.buildNativeExecutor({
          onPhysicalDispatch: recordPhysicalSend(initialAccounting.onPhysicalDispatch),
          onRecoveryPhysicalDispatch: recordPhysicalSend(),
          preOutputRefusalHold: env.preOutputRefusalHold(),
        })).then(preOutputRefusals.observe);
      },
      {
        abortSignal: upstream.signal, label: safeHostLabel(state.request.url), destination: errorDestinationLabel(state.request.url),
        attempts: sendBudgetState.initialSendAllowance(transientSendAttempts()),
        overloadBackoff: overloadBackoff(), reserveRetrySpend,
        onSendsConsumed: initialAccounting.report, claimAmbiguousResend: pacing.claimPreHeaderResend,
        offlineWait: options.comboAttempt ? undefined : createProviderOfflineResendWait(route.providerName, route.provider, state.request.url, config.offlineResendWaitSec),
      },
    );
  } catch (err) {
    preOutputRefusals.recordOnLocalExit(err, options.abortSignal?.aborted === true || req.signal.aborted, config, admissionState.authCtx, route.provider, route.modelId);
    return env.transportFailureResponse(err);
  } finally {
    state.request.releaseBodyObservation?.();
  }

  const rebuildAndRefetch = createPassthroughRebuildFetcher(env, nativeTransport);
  const recovered = await runPassthroughRecoveryLoop(env, initialResponse, nativeTransport, rebuildAndRefetch, () => pacing.ambiguousResend()?.selfContained === true, sendAmbiguousReplacement);
  if ("returned" in recovered) return recovered.returned;
  const upstreamResponse = await guardPassthroughCompletion(recovered.upstreamResponse, state.request, config, upstream.signal, logCtx, rebuildAndRefetch);
  return buildPassthroughExchangeResult(env, tools, upstreamResponse, recovered.pool401OutcomeSettled);
}

export type PassthroughExchange = Exclude<Awaited<ReturnType<typeof preparePassthroughExchange>>, Response | PassthroughAdapterHandoff>;
