import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { formatErrorResponse } from "../../bridge";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { codexProbeLeaseId, codexProbeQuotaScope, codexTransientProbeGrant, releaseCodexAuthContextProbeLease, unwrapUpstreamRetryEvidenceError, type CodexAuthContext } from "../../codex/auth-context";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { codexFailureWindowOutcomeMeta, recordCodexUpstreamOutcome } from "../../codex/routing";
import { markProxyError } from "../../lib/client-error-body";
import { clientFacingModelText } from "../../lib/error-destination";
import { redactSecretString } from "../../lib/redact";
import type { RequestFailureStage } from "../../lib/request-failure-model";
import { classifyTransportFailureKind } from "../../lib/upstream-reachability";
import { isAutomaticReplayBlocked, retainPacedRetryResponse, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { isRetryableOAuthRefreshRefusal, publicOAuthAuthenticationErrorMessage, publicOAuthErrorPresentation, type OAuthAccessSnapshot } from "../../oauth";
import { wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import { recordDistributedResponseFailure } from "../../providers/api-key-response-ownership";
import type { transientRetryPolicyFor } from "../../providers/key-failover";
import { resolveProviderTransport } from "../../providers/xai-transport";
import { ContinuationReplayRequiredError } from "../../responses/continuation-replay-required";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { unboundPoolSpendRefusalResponse } from "../workflow-refusal";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import type { CodexWsCooldownTurn } from "./codex-ws-cooldown";
import { streamingContextOverflowResponse } from "./context-overflow";
import { refreshNativeMainForwardAuth, refreshPoolForwardAuth, readPool401, withClaudeNativeSession } from "./core-auth";
import { PoolPreOutputRefusals, rotateCodexPoolOnRefusals, subscriptionPreOutputRefusalHold, usesCodexForwardPoolAuth } from "./core-codex-account";
import { clientCancelledResponse, localOAuthPoolRefusalResponse } from "./core-errors";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { bindRouteReasoningReplayScope } from "./core-replay";
import type { physicalSendAccounting } from "./deferred-send-reporter";
import { applyJevQuotaPacing, type createPacedDispatchGuard, type createPacingDispatchObserver } from "./jev-quota-pacing-apply";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { requestPacingOverloadResponse } from "./pacing-overload";
import { continuationReplayRequiredResponse } from "./passthrough-build-error";
import { adoptCodexWsStage, capturePassthroughAffinity, observePassthroughCodexModelDenial } from "./passthrough-observations";
import { discardResponseBody } from "./recovery-attempt-primitives";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesSendBudget } from "./request-send-budget";
import { CopilotAutoAdapterHandoff, type ResponsesTransport } from "./request-transport";
import type { ResponsesEffects } from "./response-effects";
import { spendLedgerStorageErrorResponse } from "./spend-storage-error";
import { describeUpstreamConnectFailure } from "./upstream-error";
import type { UpstreamHostCircuitGuard } from "./upstream-host-circuit";

export interface PassthroughAdapterHandoff { kind: "adapter-handoff" }

export type PassthroughCredentialReplay = ReturnType<ResponsesTransport["createCredentialReplayAttempt"]>;

export type PassthroughRequestState = Pick<
  PreparedResponsesRequest,
  | "route" | "toolBridgeMaps" | "parsed" | "translatorBudget" | "responseStateOptions" | "selectedForwardHeaders"
  | "clientRequestedStream" | "inboundWire" | "clientDeclaredEmptyToolCatalog" | "substituteMainCredential"
  | "callerAuthHeaders" | "subagentFallbackAccountId"
>;

export type PassthroughTransportState = Pick<
  ResponsesTransport,
  | "adapter" | "genericFailoverAccountId" | "passiveQuotaWriterGeneration" | "oauthDispatch"
  | "recoverAutoPausedSelection" | "resolveSelectionAdapter" | "resolveCopilotSelection" | "copilotRefusalResponse"
  | "oauth401ReplayAttempted" | "activeAdapter" | "runTurnAdapter" | "invalidateSameTargetRequest"
  | "isOAuth401ReplayProvider" | "sentOAuthSnapshot" | "refreshResolvedOAuthSelection" | "replayOAuthCredentialSnapshot"
  | "genericFailovers" | "genericFailoverLimit" | "applyFailoverSnapshot" | "noteRoutedAttemptSend"
  | "createCredentialReplayAttempt" | "credentialReplayHandoff" | "deferPhysicalAttribution"
  | "selectionIsCurrent" | "requestBindings"
>;

export type PassthroughSendBudgetState = Pick<
  ResponsesSendBudget,
  | "remainingTransientSendBudget" | "noteTransientSends" | "transientSendReporter" | "continuationSendReporter"
  | "recoverySendAllowance" | "recoveryClassFor" | "sendBudgetExhausted" | "claimAmbiguousResend"
  | "ambiguousResendSpent" | "reserveCredentialHop" | "pendingHopPermit" | "workflowRootId"
  | "sendsUsed" | "targetSendsUsed" | "compactHandoffSendCeiling" | "noteTargetSends"
  | "initialSendAllowance" | "noteInitialDispatch" | "adapterSendBudget"
>;

export type PassthroughEffectsSlice = Pick<
  ResponsesEffects,
  | "refreshRequestToolAliases" | "routedMuseToolNameAliases" | "plaintextV2AgentMessageToolNames"
  | "routedNamespaceToolAliases" | "plaintextV2AgentMessageAliasedToolNames" | "notifyResponseComplete"
>;

export interface PassthroughDispatchState {
  request: AdapterRequest; estimate: number | undefined;
  lastDistributedResponse: Response | undefined; currentStatus: number;
}

export interface PassthroughDispatchEnv {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
  admissionState: ResponsesAdmissionState; requestState: PassthroughRequestState;
  transportState: PassthroughTransportState; responseEffects: PassthroughEffectsSlice;
  sendBudgetState: PassthroughSendBudgetState; hostCircuit: UpstreamHostCircuitGuard;
  codexWsCooldown: CodexWsCooldownTurn; upstream: AbortController; cleanupUpstreamAbort: () => void;
  connectMs: number; sendConnectMs: () => number; upstreamRequestsStream: boolean; canonicalBufferedJson: boolean;
  state: PassthroughDispatchState; preOutputRefusals: PoolPreOutputRefusals;
  preOutputRefusalHold: () => ReturnType<typeof subscriptionPreOutputRefusalHold>;
  transientSendPolicy: () => ReturnType<typeof transientRetryPolicyFor>; transientSendAttempts: () => number;
  configuredTransientSendBudgetExhausted: () => boolean;
  overloadBackoff: () => ReturnType<typeof transientRetryPolicyFor> extends infer P ? P extends { overloadBackoff?: infer B } ? B : undefined : undefined;
  reserveRetrySpend: () => boolean;
  sendAccounting: (permit?: Parameters<PassthroughSendBudgetState["transientSendReporter"]>[0]) => ReturnType<typeof physicalSendAccounting>;
  adoptObservedResponse: <T extends Response>(response: T) => T;
  onWireSend: ReturnType<typeof createPacingDispatchObserver>; recordPhysicalSend: (next?: () => void) => () => void;
  dispatchGuard: () => ReturnType<typeof createPacedDispatchGuard> | undefined;
  claimRecoveryResend: (stage: RequestFailureStage) => boolean; claimPreHeaderResend: () => boolean;
  recordReplayAndPhysicalSend: (retryRequest: AdapterRequest, body: BodyInit | null | undefined) => void;
  refreshUndeclaredToolGuard: (request: AdapterRequest) => void; recordPassthroughReasoning: (request: AdapterRequest) => void;
  refuseOversizedOutboundBody: (builtRequest: AdapterRequest, refusalAuthCtx?: CodexAuthContext) => Response | undefined;
  bindRefreshedAdapter: (adapter: ProviderAdapter, publishAttempt?: boolean) => void;
  handoffToChat: (adapter: ProviderAdapter, replay?: PassthroughCredentialReplay) => PassthroughAdapterHandoff;
  transportFailureResponse: (err: unknown, replay?: PassthroughCredentialReplay) => Response | PassthroughAdapterHandoff;
}

export type PassthroughRebuildFn = (
  recovery: AttemptRecoveryKind,
  preserveFailureResponse?: Response,
  staged?: PassthroughCredentialReplay,
) => Promise<Response | { failed: Response | PassthroughAdapterHandoff }>;

export function refuseOversizedPassthroughBody(
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options">,
  requestState: Pick<PreparedResponsesRequest, "clientRequestedStream" | "translatorBudget">,
  upstream: AbortController,
  hostCircuit: UpstreamHostCircuitGuard,
  builtRequest: AdapterRequest,
  refusalAuthCtx: CodexAuthContext,
): Response | undefined {
  const { config, logCtx, options } = requestContext;
  const result = checkOutboundBodySize(builtRequest.body, config.maxUpstreamBodyBytes);
  if (result.admitted) return undefined;
  builtRequest.releaseBodyObservation?.();
  upstream.abort();
  hostCircuit.release();
  releaseCodexAuthContextProbeLease(refusalAuthCtx);
  logCtx.errorCode = "outbound_body_too_large";
  console.warn(`[responses] refused an oversized outbound body: bytes=${result.bytes} limit=${result.limit} input_images=${result.imageCount} image_bytes=${result.imageBytes} model=${JSON.stringify(clientFacingModelText(options.clientModelLabel))}`);
  if (requestState.clientRequestedStream) {
    return streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), requestState.translatorBudget);
  }
  return formatErrorResponse(413, "outbound_body_too_large", describeOutboundBodyRefusal(result));
}

export function mapPassthroughTransportFailure(
  env: Pick<PassthroughDispatchEnv, "requestContext" | "admissionState" | "requestState" | "transportState" | "hostCircuit" | "connectMs" | "state" | "bindRefreshedAdapter" | "handoffToChat">,
  err: unknown,
  replay?: PassthroughCredentialReplay,
): Response | PassthroughAdapterHandoff {
  const { requestContext: { config, logCtx, options, req }, admissionState, requestState: { route }, hostCircuit } = env;
  const releaseAll = (): void => { hostCircuit.release(); releaseCodexAuthContextProbeLease(admissionState.authCtx); };
  if (options.abortSignal?.aborted || req.signal.aborted) { releaseAll(); return clientCancelledResponse(); }
  const replayRefusal = continuationReplayRequiredResponse(err);
  if (replayRefusal) { releaseAll(); return replayRefusal; }
  if (env.state.lastDistributedResponse) recordDistributedResponseFailure(env.state.lastDistributedResponse, config, route.providerName, options.abortSignal);
  if (err instanceof SendBudgetExhaustedError) {
    logCtx.terminalSource = "synthetic"; releaseAll();
    return unboundPoolSpendRefusalResponse(logCtx) ?? markProxyError(formatErrorResponse(429, "request_send_budget_exhausted", err.message));
  }
  const refusal = unwrapUpstreamRetryEvidenceError(err);
  if (refusal instanceof CopilotAutoAdapterHandoff) {
    env.bindRefreshedAdapter(refusal.adapter, !replay);
    return env.handoffToChat(refusal.adapter, replay);
  }
  const pacingRefusal = requestPacingOverloadResponse(refusal);
  if (pacingRefusal) logCtx.terminalSource = "synthetic";
  const localDispatchRefusal = pacingRefusal ?? env.transportState.copilotRefusalResponse(refusal);
  if (localDispatchRefusal) { releaseAll(); return localDispatchRefusal; }
  const oauthRefusal = localOAuthPoolRefusalResponse(refusal, { comboAttempt: options.comboAttempt, logCtx });
  if (oauthRefusal) { releaseAll(); return oauthRefusal; }
  const localRefusal = spendLedgerStorageErrorResponse(err, logCtx)
    ?? mapCodexAuthContextErrorToResponse(refusal, { now: Date.now(), accountSelector: route.codexAccountNamespace });
  if (localRefusal) { releaseAll(); return localRefusal; }
  const outcome = classifyTransportFailureKind(err);
  hostCircuit.recordFailure(outcome, err);
  if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) {
    recordCodexUpstreamOutcome(config, admissionState.authCtx.accountId, outcome, {
      ...codexFailureWindowOutcomeMeta(admissionState.authCtx),
      threadId: admissionState.authCtx.affinityKey, fixedAccount: admissionState.authCtx.fixedAccount, modelId: route.modelId,
      probeLeaseId: codexProbeLeaseId(admissionState.authCtx), probeQuotaScope: codexProbeQuotaScope(admissionState.authCtx),
      transientProbe: codexTransientProbeGrant(admissionState.authCtx), writerGeneration: admissionState.authCtx.writerGeneration,
    });
  }
  const msg = outcome === "timeout" ? `Provider connect timeout after ${env.connectMs}ms` : describeUpstreamConnectFailure(err, env.connectMs);
  return formatErrorResponse(502, "upstream_error", msg);
}

export async function recoverPassthroughCodex401(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  canReplay: boolean,
  codex401State: { kind: "main" | "stored" | null; pool401OutcomeSettled: boolean },
  fetchCredentialReplay: (commit: PassthroughCredentialReplay, adapter: string, notify?: () => void, retryFrom?: Response) => Promise<Response>,
): Promise<{ kind: "none" | "continue" | "break"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { config, logCtx, options, req }, admissionState, requestState, transportState, upstream } = env;
  const { parsed, route, inboundWire, translatorBudget, substituteMainCredential } = requestState;
  if (upstreamResponse.status !== 401 || wasPermanentAccountRefusal(upstreamResponse) || isAutomaticReplayBlocked(upstreamResponse)
    || !usesCodexForwardPoolAuth(admissionState.authCtx, route.provider) || codex401State.kind !== null) {
    return { kind: "none", response: upstreamResponse };
  }
  codex401State.kind = admissionState.authCtx.kind === "pool" ? "stored" : "main";
  const commit = canReplay ? transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-401") : undefined;
  const poolAuthCtx = admissionState.authCtx.kind === "pool" ? admissionState.authCtx : undefined;
  const rejection = await readPool401(poolAuthCtx, upstreamResponse, upstream.signal);
  const retryFrom = canReplay && env.reserveRetrySpend() ? await retainPacedRetryResponse(upstreamResponse, upstream.signal) : undefined;
  if (canReplay && !retryFrom) discardResponseBody(upstreamResponse);
  const poolReplay = poolAuthCtx
    ? await refreshPoolForwardAuth({ req, config, route, authCtx: poolAuthCtx, rejection, substituteMainCredential, options, logCtx: canReplay ? logCtx : undefined })
    : undefined;
  const replay = poolReplay ?? await refreshNativeMainForwardAuth({ req, config, route, authCtx: admissionState.authCtx, substituteMainCredential, options });
  if (poolAuthCtx && poolReplay && !poolReplay.ok && poolReplay.quarantine) {
    recordCodexUpstreamOutcome(config, poolAuthCtx.accountId, 401, {
      threadId: poolAuthCtx.affinityKey, fixedAccount: poolAuthCtx.fixedAccount, modelId: route.modelId,
      writerGeneration: poolAuthCtx.writerGeneration, credentialGeneration: poolReplay.quarantineGeneration ?? poolAuthCtx.generation,
      ...poolReplay.quarantineEvidence,
    });
  }
  if (!commit) {
    if (!replay.ok) discardResponseBody(replay.response);
    if (upstream.signal.aborted || req.signal.aborted) {
      discardResponseBody(upstreamResponse); upstream.abort(); releaseCodexAuthContextProbeLease(admissionState.authCtx);
      return { kind: "return", response: clientCancelledResponse() };
    }
    codex401State.pool401OutcomeSettled = true;
    return { kind: "break", response: upstreamResponse };
  }
  if (!replay.ok) {
    discardResponseBody(retryFrom); upstream.abort(); releaseCodexAuthContextProbeLease(admissionState.authCtx);
    return { kind: "return", response: replay.response };
  }
  const rejectedAuthCtx = admissionState.authCtx, rejectedAccountLabel = logCtx.accountLogLabel, rejectedProvider = route.provider;
  admissionState.authCtx = replay.authCtx;
  if (retryFrom) logCtx.accountLogLabel = codexAuthContextLogLabel(replay.authCtx, config);
  route.provider = replay.provider;
  requestState.selectedForwardHeaders = withClaudeNativeSession(replay.headers, replay.provider, options.claudeNativeSessionId);
  const replayAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, replay.provider, inboundWire, route.staticPolicy), config.cacheRetention,
  );
  if (!("passthrough" in replayAdapter) || !replayAdapter.passthrough) {
    upstream.abort();
    return { kind: "return", response: formatErrorResponse(502, "upstream_error", "Native main refresh changed the provider wire unexpectedly") };
  }
  bindRouteReasoningReplayScope({
    parsed, providerName: route.providerName, provider: replay.provider, adapterName: replayAdapter.name,
    codexAuthContext: admissionState.authCtx, forwardHeaders: requestState.selectedForwardHeaders,
  });
  let built: AdapterRequest | undefined;
  try {
    applyJevQuotaPacing(parsed, route, admissionState.authCtx, Date.now(), config, requestState.selectedForwardHeaders, options.codexAuthPolicy);
    built = await replayAdapter.buildRequest(parsed, { headers: requestState.selectedForwardHeaders, providerName: route.providerName, translatorBudget });
    env.state.request = built;
    env.responseEffects.refreshRequestToolAliases(built);
    env.refreshUndeclaredToolGuard(built);
    const replayBodyRefusal = env.refuseOversizedOutboundBody(built);
    if (replayBodyRefusal) return { kind: "return", response: replayBodyRefusal };
    let replayNotified = false;
    upstreamResponse = await fetchCredentialReplay(commit, replayAdapter.name, () => {
      if (codex401State.kind === "stored" && !replayNotified) { replayNotified = true; options.onStoredPool401ReplayDispatched?.(); }
    }, retryFrom);
  } catch (err) {
    return { kind: "return", response: env.transportFailureResponse(err) };
  } finally {
    built?.releaseBodyObservation?.();
  }
  if (retryFrom && upstreamResponse === retryFrom) {
    admissionState.authCtx = rejectedAuthCtx; logCtx.accountLogLabel = rejectedAccountLabel; route.provider = rejectedProvider;
    releaseCodexAuthContextProbeLease(replay.authCtx);
    codex401State.pool401OutcomeSettled = true;
    return { kind: "break", response: upstreamResponse };
  }
  return { kind: "continue", response: upstreamResponse };
}

export async function recoverPassthroughOAuth401(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  oauth401State: { attempted: boolean },
  budgetExhausted: () => boolean,
  fetchCredentialReplay: (commit: PassthroughCredentialReplay, adapter: string) => Promise<Response>,
): Promise<{ kind: "none" | "updated"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { config, options, req }, requestState: { parsed, route, inboundWire, translatorBudget }, transportState, upstream } = env;
  if (upstreamResponse.status !== 401 || wasPermanentAccountRefusal(upstreamResponse) || isAutomaticReplayBlocked(upstreamResponse)
    || !transportState.isOAuth401ReplayProvider || !transportState.sentOAuthSnapshot || oauth401State.attempted || budgetExhausted()) {
    return { kind: "none", response: upstreamResponse };
  }
  oauth401State.attempted = transportState.oauth401ReplayAttempted = true;
  const commit = transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-401");
  discardResponseBody(upstreamResponse);
  let refreshed: OAuthAccessSnapshot;
  try {
    refreshed = await transportState.refreshResolvedOAuthSelection(transportState.sentOAuthSnapshot);
  } catch (err) {
    upstream.abort(); releaseCodexAuthContextProbeLease(env.admissionState.authCtx);
    if (options.abortSignal?.aborted || req.signal.aborted) return { kind: "return", response: clientCancelledResponse() };
    if (isRetryableOAuthRefreshRefusal(err, route.providerName)) {
      return { kind: "return", response: markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(err), { retryAfter: "1" }), publicOAuthErrorPresentation(err)) };
    }
    return { kind: "return", response: markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err)) };
  }
  if (route.provider.googleMode === "cloud-code-assist" && !refreshed.projectId) {
    upstream.abort(); releaseCodexAuthContextProbeLease(env.admissionState.authCtx);
    return { kind: "return", response: markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(new Error("Cloud Code Assist project is required")))) };
  }
  if (route.providerName === "kiro") parsed._kiroAuthContext = { ...(refreshed.kiro ?? {}) };
  let refreshedProvider = resolveProviderTransport(
    route.providerName,
    { ...route.provider, apiKey: refreshed.accessToken, ...(refreshed.projectId ? { project: refreshed.projectId } : {}) },
    parsed.options.promptCacheKey,
    route.providerName === "github-copilot" ? resolveCopilotApiBaseUrl(refreshed.apiBaseUrl) : undefined,
  );
  try { await transportState.resolveCopilotSelection(parsed, false, refreshedProvider); }
  catch (err) { return { kind: "return", response: env.transportFailureResponse(err) }; }
  refreshedProvider = route.provider;
  if (route.providerName !== "github-copilot") {
    transportState.sentOAuthSnapshot = refreshed;
    transportState.replayOAuthCredentialSnapshot = { accountId: refreshed.accountId, generation: refreshed.generation };
  }
  const refreshedAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, refreshedProvider, inboundWire, route.staticPolicy), config.cacheRetention,
  );
  env.bindRefreshedAdapter(refreshedAdapter, false);
  if (!("passthrough" in refreshedAdapter) || !refreshedAdapter.passthrough) {
    if (route.providerName === "github-copilot" && refreshedAdapter.name === "openai-chat") {
      return { kind: "return", response: env.handoffToChat(refreshedAdapter, commit) };
    }
    upstream.abort();
    return { kind: "return", response: formatErrorResponse(502, "upstream_error", "OAuth refresh changed the provider wire unexpectedly") };
  }
  let built: AdapterRequest;
  try {
    built = await refreshedAdapter.buildRequest(parsed, { headers: env.requestState.selectedForwardHeaders, providerName: route.providerName, translatorBudget });
    env.state.request = built;
    env.responseEffects.refreshRequestToolAliases(built);
  } catch (err) {
    if (err instanceof CodexInstallationIdUnavailableError || err instanceof ContinuationReplayRequiredError) {
      return { kind: "return", response: env.transportFailureResponse(err) };
    }
    upstream.abort();
    if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
    return { kind: "return", response: formatErrorResponse(400, "invalid_request_error", redactSecretString(err instanceof Error ? err.message : String(err))) };
  }
  env.refreshUndeclaredToolGuard(built);
  const refreshedBodyRefusal = env.refuseOversizedOutboundBody(built);
  if (refreshedBodyRefusal) return { kind: "return", response: refreshedBodyRefusal };
  try {
    return { kind: "updated", response: await fetchCredentialReplay(commit, refreshedAdapter.name) };
  } catch (err) {
    return { kind: "return", response: env.transportFailureResponse(err, commit) };
  } finally {
    built.releaseBodyObservation?.();
  }
}

export async function runPassthroughPoolRotation(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  poolTraversal: Parameters<typeof rotateCodexPoolOnRefusals>[0]["traversal"],
  codex401ReplayKind: "main" | "stored" | null,
  configuredSendsRemaining: () => number | undefined,
): Promise<{ response: Response } | { returned: Response | PassthroughAdapterHandoff }> {
  const { requestContext: { config, logCtx, options, req }, admissionState, requestState, sendBudgetState } = env;
  const { route, parsed, callerAuthHeaders, substituteMainCredential } = requestState;
  const captureAffinityResponse = (
    response: Response,
    captureAuthCtx: CodexAuthContext = admissionState.authCtx,
    captureRequest: AdapterRequest = env.state.request,
    credentialSubstituted = substituteMainCredential || captureAuthCtx.kind === "pool" || captureAuthCtx.kind === "main-pool",
  ): void => {
    capturePassthroughAffinity(response, req.headers, captureRequest.headers, captureAuthCtx, route, parsed.modelId, credentialSubstituted);
  };
  recordDistributedResponseFailure(env.state.lastDistributedResponse ?? upstreamResponse, config, route.providerName, options.abortSignal);
  captureAffinityResponse(upstreamResponse);
  const poolRotation = await rotateCodexPoolOnRefusals({
    traversal: poolTraversal, upstreamResponse, authCtx: admissionState.authCtx, callerAuthHeaders,
    config, route, parsed, logCtx, options: { ...options, workflowRootId: sendBudgetState.workflowRootId, codexWsCooldown: env.codexWsCooldown },
    codex401ReplayKind, configuredSendsRemaining,
    upstream: env.upstream, connectMs: env.connectMs, stream: env.upstreamRequestsStream, httpOnly: env.canonicalBufferedJson,
    preOutputRefusalHold: env.preOutputRefusalHold,
    observeModelDenial: (response, authCtx) => observePassthroughCodexModelDenial(response, authCtx, route.modelId, parsed.modelId, options.abortSignal),
    onPhysicalSend: (retryRequest, body) => { sendBudgetState.noteTargetSends(1); env.recordReplayAndPhysicalSend(retryRequest, body); },
    onResponse: (response, retryAuthCtx, retryRequest) => {
      adoptCodexWsStage(response, logCtx);
      captureAffinityResponse(response, retryAuthCtx, retryRequest, retryAuthCtx.kind !== "main");
    },
    onRetried: retry => {
      admissionState.authCtx = retry.authCtx;
      env.state.request = retry.request;
      env.responseEffects.refreshRequestToolAliases(retry.request);
      env.refreshUndeclaredToolGuard(retry.request);
      requestState.selectedForwardHeaders = retry.selectedForwardHeaders;
      requestState.subagentFallbackAccountId = retry.authCtx.accountId;
    },
  });
  if (poolRotation.kind === "transport") {
    admissionState.authCtx = poolRotation.authCtx;
    return { returned: env.transportFailureResponse(poolRotation.error) };
  }
  return { response: env.preOutputRefusals.restore(poolRotation.upstreamResponse) };
}
