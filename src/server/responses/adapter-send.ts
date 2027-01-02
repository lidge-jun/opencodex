import type { AdapterRequest } from "../../adapters/base";
import { hostedAdvisorCredentials } from "../../adapters/anthropic/advisor-tool";
import { formatErrorResponse } from "../../bridge";
import { effectiveAccountAutoPause } from "../../config/account-auto-pause-revisions";
import { isLocalUpstream } from "../../lib/local-upstream";
import { createProviderOfflineResendWait } from "../../lib/offline-resend";
import { hasWorkflowSendObserver } from "../../lib/request-execution-budget";
import { authorizeResendForRecovery } from "../../lib/request-resend-gate";
import { applyUpstreamRecoveryInit, errorDestinationLabel, fetchWithResetRetry, fetchWithTransientRetry, RESET_RETRY_MAX_ATTEMPTS, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { chargeWorkflowSends } from "../../lib/workflow-budget";
import { isGenericOAuthFailoverEnabled } from "../../oauth/generic-account-failover";
import { isAnthropicBillingKeyPool } from "../../providers/anthropic-billing-recovery";
import { resetReplayPolicyFor, transientRetryPolicyFor } from "../../providers/key-failover";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { withProviderRequestSlot } from "../../providers/request-pacing";
import { recordSessionInspectorAdapterRequest } from "../../session-inspector/request-log-hook";
import { providerConnectTimeoutMs, resolveConnectTimeoutMs } from "../../stall-timeout";
import type { AttemptRecoveryKind } from "../../usage/log";
import { recordAttemptCredentialSource, sealRequestAttemptIdentity } from "../request-log";
import { createAntigravityModelDenialRecovery } from "./antigravity-model-denial-recovery";
import { captureAntigravityQuarantineTrust } from "./antigravity-validation-refusal";
import { clientCancelledResponse } from "./core-errors";
import { linkAbortSignal } from "./core-lifetime";
import { responsesTimeoutProvider, type ResponsesAdmissionState, type ResponsesRequestContext } from "./core-options";
import { deferPhysicalSendReporter } from "./deferred-send-reporter";
import { fetchWithHeaderTimeout } from "./header-timeout";
import { providerFetch } from "./provider-fetch";
import { safeHostLabel } from "./upstream-host";
import { createAnthropicImageRecovery } from "./image-context-recovery";
import { createPacedDispatchGuard, createPacingDispatchObserver } from "./jev-quota-pacing-apply";
import { observeResponsesRecoveryResponse } from "./non-replayable-error";
import type { PreparedResponsesRequest } from "./request-prepare";
import { transientSendCapFor, type ResponsesSendBudget } from "./request-send-budget";
import { bindAdapterResponseSpend } from "./request-spend";
import { responsesSpendTarget } from "./request-spend-target";
import type { ResponsesTransport } from "./request-transport";
import { ambiguousResendAllowanceFor, selfContainedResponsesBody } from "./reset-replay";
import type { ResponsesEffects } from "./response-effects";
import type { AdapterEvent } from "../../types";
import { isContentEvent } from "./empty-completion-guard";

export type AdapterDispatchRequestState = Pick<PreparedResponsesRequest, "parsed" | "toolBridgeMaps" | "translatorBudget" | "completedToolBlocks" | "selectedForwardHeaders" | "route" | "inboundWire" | "clientRequestedStream" | "subagentQuotaFailureModel" | "subagentFallbackAccountId">;

export type AdapterDispatchTransportState = Pick<ResponsesTransport, "activeAdapter" | "adapter" | "pinAnthropicImageRecovery" | "sameTargetRequest" | "sameTargetParsed" | "sameTargetToken" | "transportToken" | "oauthDispatch" | "triedKeyPoolKeys" | "recoverAutoPausedSelection" | "imageTierBias" | "oauth401ReplayAttempted" | "isOAuth401ReplayProvider" | "sentOAuthSnapshot" | "refreshResolvedOAuthSelection" | "replayOAuthCredentialSnapshot" | "invalidateSameTargetRequest" | "resolveSelectionAdapter" | "resolveCopilotSelection" | "copilotRefusalResponse" | "anthropicInstance" | "currentAnthropicRouteDecision" | "anthropicRouteDecision" | "anthropicPoolAccountId" | "anthropicPoolFailovers" | "triedAnthropicAccountIds" | "anthropicSessionKey" | "commitResolvedOAuthSelection" | "genericFailoverAccountId" | "genericFailovers" | "genericFailoverLimit" | "anthropicFailoverLimit" | "anthropicProvenWindowFailoverLimit" | "applyFailoverSnapshot" | "noteRoutedAttemptSend" | "deferPhysicalAttribution" | "commitAdapterAttemptSend" | "createCredentialReplayAttempt" | "credentialReplayHandoff">;

export type AdapterDispatchSendBudgetState = Pick<ResponsesSendBudget, "adapterSendBudget" | "adapterDispatchBudget" | "noteAdapterPhysicalSend" | "noteAdapterRecoveryWithheld" | "imageRecoverySendReporter" | "remainingTransientSendBudget" | "transientSendReporter" | "recoverySendAllowance" | "recoveryClassFor" | "sendBudgetExhausted" | "reserveCredentialHop" | "pendingHopPermit" | "workflowRootId" | "claimAmbiguousResend" | "sendsUsed" | "targetSendsUsed" | "compactHandoffSendCeiling" | "initialSendAllowance" | "noteInitialDispatch">;

export type CredentialReplay = ReturnType<AdapterDispatchTransportState["createCredentialReplayAttempt"]>;

export interface AdapterSendContext {
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "logCtx" | "req">;
  admissionState: ResponsesAdmissionState; requestState: AdapterDispatchRequestState;
  transportState: AdapterDispatchTransportState;
  responseEffects: Pick<ResponsesEffects, "cancelResponseCompletion" | "notifyResponseComplete" | "refreshRequestToolAliases">;
  sendBudgetState: AdapterDispatchSendBudgetState; upstream: AbortController; cleanupUpstreamAbort: () => void;
  sendConnectMs: () => number; claimPreHeaderResend: () => boolean;
  observeDispatch: (request: AdapterRequest) => ReturnType<typeof createPacingDispatchObserver>;
  dispatchGuard: () => ReturnType<typeof createPacedDispatchGuard> | undefined;
  antigravityDenial: ReturnType<typeof createAntigravityModelDenialRecovery>;
  billingPoolRequest: boolean; reserveCompactRetrySpend: () => boolean; genericRefetchCountsSends: () => boolean;
}

function shouldDeferGenericSend(request: AdapterRequest, route: PreparedResponsesRequest["route"], billingPoolRequest: boolean, managed: boolean): boolean {
  return managed || billingPoolRequest || (route.providerName === "github-copilot" && route.provider.authMode !== "forward") || hostedAdvisorCredentials.has(request);
}

export async function buildInitialAdapterRequest(
  ctx: AdapterSendContext,
  handoffReplay: AdapterDispatchTransportState["credentialReplayHandoff"],
  onBuildError: (err: unknown, initialRequest?: AdapterRequest) => Response,
): Promise<{ request: AdapterRequest; inputTokenEstimate: number | undefined } | Response> {
  const { logCtx } = ctx.requestContext;
  const { parsed, route, translatorBudget, selectedForwardHeaders, completedToolBlocks } = ctx.requestState;
  const { activeAdapter } = ctx.transportState;
  let initialRequest: AdapterRequest | undefined;
  try {
    initialRequest = await activeAdapter.buildRequest(parsed, {
      headers: selectedForwardHeaders, completedToolBlocks,
      providerName: route.providerName, translatorBudget, abortSignal: ctx.upstream.signal,
    });
    ctx.responseEffects.refreshRequestToolAliases(initialRequest);
    recordSessionInspectorAdapterRequest(logCtx, parsed, initialRequest, route.providerName, activeAdapter.name);
    const inputTokenEstimate = typeof initialRequest.usageLog?.inputTokens === "number" ? initialRequest.usageLog.inputTokens : undefined;
    if (!handoffReplay && inputTokenEstimate !== undefined) logCtx.usageLogInputTokens = inputTokenEstimate;
    return { request: initialRequest, inputTokenEstimate };
  } catch (err) {
    return onBuildError(err, initialRequest);
  }
}

/**
 * After text or a tool call no recovery resends this exact request, so a long stream must not hold its body.
 * The URL stays for the local-upstream check; a later leg rebuilds from the parsed request.
 */
export function releaseSettledRequestBody(transportState: Pick<ResponsesTransport, "sameTargetRequest" | "sameTargetParsed">, event: AdapterEvent): void {
  const settled = transportState.sameTargetRequest;
  if (!settled || !transportState.sameTargetParsed || !isContentEvent(event)) return;
  transportState.sameTargetParsed = undefined;
  transportState.sameTargetRequest = { url: settled.url, method: settled.method, headers: settled.headers, body: "" };
}

export async function buildRetryAdapterRequest(
  ctx: AdapterSendContext,
  recovery: AttemptRecoveryKind,
  preserveFailureResponse: Response | undefined,
  replay: CredentialReplay | undefined,
  onBuildError: (err: unknown, preserveFailureResponse?: Response, recovery?: AttemptRecoveryKind) => Response,
): Promise<{ retryRequest: AdapterRequest; retryEstimate: number | undefined } | { failed: Response }> {
  const { logCtx } = ctx.requestContext;
  const { parsed, route, translatorBudget, selectedForwardHeaders, completedToolBlocks } = ctx.requestState;
  const { transportState } = ctx;
  let retryRequest: AdapterRequest;
  if (transportState.sameTargetRequest !== undefined && transportState.sameTargetParsed === parsed && transportState.sameTargetToken === transportState.transportToken) {
    retryRequest = transportState.sameTargetRequest;
  } else {
    try {
      retryRequest = await transportState.activeAdapter.buildRequest(parsed, {
        headers: selectedForwardHeaders, completedToolBlocks,
        providerName: route.providerName, translatorBudget, abortSignal: ctx.upstream.signal,
        ...(transportState.imageTierBias > 0 ? { imageTierBias: transportState.imageTierBias } : {}),
      });
    } catch (err) {
      return { failed: onBuildError(err, preserveFailureResponse, recovery) };
    }
    transportState.sameTargetRequest = retryRequest;
    transportState.sameTargetParsed = parsed;
    transportState.sameTargetToken = transportState.transportToken;
  }
  ctx.responseEffects.refreshRequestToolAliases(retryRequest);
  const retryEstimate = typeof retryRequest.usageLog?.inputTokens === "number" ? retryRequest.usageLog.inputTokens : undefined;
  if (!replay) {
    if (retryEstimate !== undefined) logCtx.usageLogInputTokens = retryEstimate;
    if (!transportState.deferPhysicalAttribution) {
      logCtx.providerAdapter = transportState.activeAdapter.name;
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, transportState.activeAdapter.name, logCtx.accountLogLabel);
    }
    recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, transportState.activeAdapter.name);
  }
  return { retryRequest, retryEstimate };
}

export async function dispatchAdapterFetchResponse(
  ctx: AdapterSendContext,
  args: {
    request: AdapterRequest;
    tokenEstimate: number | undefined;
    recovery: AttemptRecoveryKind | undefined;
    replay?: CredentialReplay | AdapterDispatchTransportState["credentialReplayHandoff"];
    onDispatch?: () => void;
    onReplacementAdmitted?: () => void;
    onPhysicalSendExtra?: () => void;
    observeRecovery?: boolean;
  },
): Promise<Response> {
  const { config, options } = ctx.requestContext;
  const { parsed, route } = ctx.requestState;
  const { transportState, sendBudgetState, upstream } = ctx;
  let published = false;
  const publish = (): void => {
    if (published) return;
    if (args.onDispatch || args.onReplacementAdmitted) upstream.signal.throwIfAborted();
    args.onDispatch?.();
    published = true;
    if (args.replay) args.replay(args.request, transportState.activeAdapter.name);
    else transportState.commitAdapterAttemptSend(args.request, transportState.activeAdapter.name, args.recovery);
    args.onReplacementAdmitted?.();
  };
  const producer = sendBudgetState.adapterDispatchBudget?.beginSpendProducer?.();
  try {
    const response = await withProviderRequestSlot(route.providerName, route.provider, route.modelId, upstream.signal, pacingSlot =>
      transportState.activeAdapter.fetchResponse!(args.request, {
        kiroPreferAccountFailover: route.providerName === "kiro" && isGenericOAuthFailoverEnabled(config, "kiro"),
        abortSignal: upstream.signal, timeoutMs: ctx.sendConnectMs(), sendBudget: sendBudgetState.adapterDispatchBudget,
        ...(options.providerPersistent ? { maxAttempts: 1 } : {}),
        onPhysicalSend: send => {
          ctx.antigravityDenial.beforeSend();
          if (transportState.activeAdapter.reportsPhysicalSends) publish();
          sendBudgetState.noteAdapterPhysicalSend(args.tokenEstimate, send);
          args.onPhysicalSendExtra?.();
        },
        onRecoveryWithheld: sendBudgetState.noteAdapterRecoveryWithheld,
        stream: parsed.stream,
        executor: providerFetch(route.provider, options.codexWsRuntimeIdentity, {
          pacingSlotAcquired: true, pacingSlot,
          dispatchOverride: transportState.oauthDispatch(args.request, parsed, "adapter", true),
          onWireSend: ctx.observeDispatch(args.request), onPhysicalDispatch: publish,
          providerName: route.providerName, modelId: route.modelId, beforeDispatch: ctx.dispatchGuard(),
        }),
      }));
    return args.observeRecovery ? await observeResponsesRecoveryResponse(response, upstream.signal) : response;
  } finally {
    producer?.close();
  }
}

export async function dispatchInitialGenericAdapter(
  ctx: AdapterSendContext,
  args: {
    builtInitialRequest: AdapterRequest;
    handoffReplay: AdapterDispatchTransportState["credentialReplayHandoff"];
    initialRecovery: AttemptRecoveryKind | undefined;
    autoPauseEnabled: boolean;
    imageRecovery: ReturnType<typeof createAnthropicImageRecovery> | undefined;
  },
): Promise<Response> {
  const { config, logCtx, options } = ctx.requestContext;
  const { parsed, route } = ctx.requestState;
  const { transportState, sendBudgetState, upstream } = ctx;
  const { builtInitialRequest, handoffReplay, initialRecovery, autoPauseEnabled, imageRecovery } = args;
  const transientPolicy = transientRetryPolicyFor(route.provider);
  const resetPolicy = resetReplayPolicyFor(route.provider);
  let handoffPermit: ResponsesSendBudget["pendingHopPermit"];
  const prepareInitialSendPlan = () => {
    const compactPrepaid = handoffPermit ?? (options.compactionRecoveryAttempted ? sendBudgetState.pendingHopPermit : undefined);
    if (compactPrepaid) sendBudgetState.pendingHopPermit = undefined;
    const receiptMode = !sendBudgetState.adapterSendBudget?.spendEnforced && Boolean(options.comboInitialSend || compactPrepaid);
    const initialSendCap = transientPolicy || resetPolicy || (options.comboAttempt && route.provider.adapter === "google")
      ? transientSendCapFor(transientPolicy?.attempts, (options.comboAttempt || compactPrepaid) ? 0 : sendBudgetState.sendsUsed)
      : transportState.anthropicInstance && !options.comboAttempt && !compactPrepaid && !autoPauseEnabled ? RESET_RETRY_MAX_ATTEMPTS : 1;
    const fetchWithRetryPolicy = (route.provider.adapter === "google" || transientPolicy) ? fetchWithTransientRetry : fetchWithResetRetry;
    const initialReporter = sendBudgetState.transientSendReporter(compactPrepaid ?? options.comboDispatchPermit);
    const deferredInitial = !receiptMode && shouldDeferGenericSend(builtInitialRequest, route, ctx.billingPoolRequest, !!options.providerPersistent)
      ? deferPhysicalSendReporter(initialReporter) : undefined;
    const trackSends = Boolean(options.providerPersistent || sendBudgetState.workflowRootId || sendBudgetState.adapterSendBudget?.spendEnforced || options.comboDispatchPermit
      || transientPolicy || resetPolicy || compactPrepaid || options.comboAttempt || transportState.anthropicInstance
      || ctx.billingPoolRequest || autoPauseEnabled || imageRecovery);
    const applyAttempts = Boolean(transientPolicy || resetPolicy || compactPrepaid || options.comboAttempt || transportState.anthropicInstance || autoPauseEnabled);
    return { compactPrepaid, receiptMode, initialSendCap, fetchWithRetryPolicy, initialReporter, deferredInitial, trackSends, applyAttempts };
  };
  try {
    if (route.providerName === "github-copilot" && sendBudgetState.adapterSendBudget && sendBudgetState.pendingHopPermit?.sendClass === "auth-recovery") {
      const original = sendBudgetState.pendingHopPermit;
      sendBudgetState.pendingHopPermit = undefined;
      original.release();
      const decision = sendBudgetState.adapterSendBudget.reserveDispatch({
        sendClass: original.sendClass, targetKey: `${route.providerName}|${builtInitialRequest.url}|${route.modelId}`, countedExternally: true,
      });
      if (!decision.allowed) throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
      handoffPermit = decision.permit;
    }
    const { compactPrepaid, receiptMode, initialSendCap, fetchWithRetryPolicy, initialReporter, deferredInitial, trackSends, applyAttempts } = prepareInitialSendPlan();
    let compactPrepaidUsed = false;
    try {
      return await fetchWithRetryPolicy(
        recovery => {
          sendBudgetState.adapterSendBudget?.startRequest?.(responsesSpendTarget(logCtx, route.providerName));
          if (!deferredInitial && !receiptMode && compactPrepaid && !compactPrepaidUsed) {
            if (!compactPrepaid.use()) throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
            compactPrepaidUsed = true;
          }
          return fetchWithHeaderTimeout(builtInitialRequest.url,
            applyUpstreamRecoveryInit({ method: builtInitialRequest.method, headers: builtInitialRequest.headers, body: builtInitialRequest.body }, recovery),
            upstream.signal, ctx.sendConnectMs(), parsed.stream,
            providerFetch(route.provider, options.codexWsRuntimeIdentity, {
              dispatchOverride: transportState.oauthDispatch(builtInitialRequest, parsed, "adapter", true),
              providerName: route.providerName, modelId: route.modelId, onWireSend: ctx.observeDispatch(builtInitialRequest),
              onPhysicalDispatch: () => {
                if (deferredInitial && !deferredInitial.beforeDispatch()) {
                  throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
                }
                if (deferredInitial && compactPrepaid && !compactPrepaidUsed) {
                  if (!compactPrepaid.use()) throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
                  compactPrepaidUsed = true;
                }
                if (receiptMode) {
                  sendBudgetState.noteInitialDispatch(compactPrepaid && !compactPrepaidUsed ? compactPrepaid : undefined);
                  compactPrepaidUsed = true;
                }
                if (handoffReplay) handoffReplay(builtInitialRequest, transportState.activeAdapter.name, recovery);
                else transportState.commitAdapterAttemptSend(builtInitialRequest, transportState.activeAdapter.name, recovery ?? initialRecovery);
              },
              beforeDispatch: ctx.dispatchGuard(),
            }));
        },
        {
          abortSignal: upstream.signal,
          label: safeHostLabel(builtInitialRequest.url), destination: errorDestinationLabel(builtInitialRequest.url),
          claimAmbiguousResend: ctx.claimPreHeaderResend, reserveRetrySpend: ctx.reserveCompactRetrySpend,
          ...(options.providerPersistent ? { attempts: 1 } : {}),
          offlineWait: options.providerPersistent || options.comboAttempt ? undefined : createProviderOfflineResendWait(route.providerName, route.provider, builtInitialRequest.url, config.offlineResendWaitSec),
          ...(trackSends ? {
            ...(applyAttempts ? { attempts: Math.min(options.providerPersistent ? 1 : Infinity, initialSendCap, sendBudgetState.initialSendAllowance(initialSendCap) + (compactPrepaid ? 1 : 0)) } : {}),
            ...(receiptMode ? {} : { onSendsConsumed: deferredInitial?.report ?? initialReporter }),
          } : {}),
        },
      );
    } finally {
      compactPrepaid?.release();
    }
  } finally {
    handoffPermit?.release();
  }
}

export async function dispatchRetryGenericAdapter(
  ctx: AdapterSendContext,
  args: {
    retryRequest: AdapterRequest;
    recovery: AttemptRecoveryKind;
    replay: CredentialReplay | undefined;
    onDispatch?: () => void;
    preserveFailureResponse?: Response;
    queuedScopeRefusal?: Response;
    onReplacementAdmitted: () => void;
    chargeFastDowngradeWorkflowSend: () => void;
  },
): Promise<Response> {
  const { logCtx, options } = ctx.requestContext;
  const { parsed, route } = ctx.requestState;
  const { transportState, sendBudgetState, upstream } = ctx;
  const { retryRequest, recovery, replay, onDispatch, preserveFailureResponse, queuedScopeRefusal } = args;
  const refetchTransientPolicy = transientRetryPolicyFor(route.provider);
  const refetchWithPolicy = (route.provider.adapter === "google" || refetchTransientPolicy) ? fetchWithTransientRetry : fetchWithResetRetry;
  const helperCountsSends = ctx.genericRefetchCountsSends();
  const prepaid = sendBudgetState.pendingHopPermit;
  const configuredTotal = refetchTransientPolicy?.attempts;
  const refetchCap = transientSendCapFor(configuredTotal, sendBudgetState.targetSendsUsed);
  const prepaidLastSlot = helperCountsSends && configuredTotal !== undefined && prepaid && refetchCap > 0 && sendBudgetState.remainingTransientSendBudget(refetchCap) === 0;
  if (prepaidLastSlot) sendBudgetState.pendingHopPermit = undefined;
  const refetchAllowance = helperCountsSends
    ? prepaidLastSlot ? { attempts: 1, permit: prepaid } : sendBudgetState.recoverySendAllowance(
      refetchCap, sendBudgetState.recoveryClassFor(recovery), `${route.providerName}|${route.modelId}|${recovery}`,
      { allowFinalRecoveryReserve: configuredTotal === undefined },
    )
    : undefined;
  let refetchPermitUsed = false;
  let dispatchConfirmed = false;
  const refetchReporter = refetchAllowance ? sendBudgetState.transientSendReporter(refetchAllowance.permit) : undefined;
  const deferredRefetch = refetchReporter && (queuedScopeRefusal || shouldDeferGenericSend(retryRequest, route, ctx.billingPoolRequest, !!options.providerPersistent) || options.comboAttempt)
    ? deferPhysicalSendReporter(refetchReporter) : undefined;
  try {
    const response = await refetchWithPolicy(
      recoveryKind => {
        sendBudgetState.adapterSendBudget?.startRequest?.(responsesSpendTarget(logCtx, route.providerName));
        const confirmDispatch = () => {
          if (refetchAllowance?.permit && !refetchPermitUsed && (!onDispatch || refetchAllowance.permit !== prepaid)) {
            if (!refetchAllowance.permit.use()) throw new SendBudgetExhaustedError(errorDestinationLabel(retryRequest.url));
            refetchPermitUsed = true;
          }
          if (!dispatchConfirmed) { onDispatch?.(); dispatchConfirmed = true; }
          if (preserveFailureResponse) args.onReplacementAdmitted();
          if (!refetchAllowance) args.chargeFastDowngradeWorkflowSend();
        };
        if (!deferredRefetch && !replay) confirmDispatch();
        return fetchWithHeaderTimeout(retryRequest.url,
          applyUpstreamRecoveryInit({ method: retryRequest.method, headers: retryRequest.headers, body: retryRequest.body }, recoveryKind),
          upstream.signal, ctx.sendConnectMs(), parsed.stream,
          providerFetch(route.provider, options.codexWsRuntimeIdentity, {
            dispatchOverride: transportState.oauthDispatch(retryRequest, parsed, "adapter", true),
            onWireSend: ctx.observeDispatch(retryRequest),
            onPhysicalDispatch: () => {
              if (replay) upstream.signal.throwIfAborted();
              if (deferredRefetch && !deferredRefetch.beforeDispatch()) throw new SendBudgetExhaustedError(errorDestinationLabel(retryRequest.url));
              if (queuedScopeRefusal) args.onReplacementAdmitted();
              if (deferredRefetch || replay) confirmDispatch();
              if (replay) replay(retryRequest, transportState.activeAdapter.name, recoveryKind);
              else transportState.commitAdapterAttemptSend(retryRequest, transportState.activeAdapter.name, recoveryKind ?? recovery);
            },
            providerName: route.providerName, modelId: route.modelId, beforeDispatch: ctx.dispatchGuard(),
          }));
      },
      {
        abortSignal: upstream.signal,
        label: safeHostLabel(retryRequest.url), destination: errorDestinationLabel(retryRequest.url),
        claimAmbiguousResend: ctx.claimPreHeaderResend, reserveRetrySpend: ctx.reserveCompactRetrySpend,
        ...(refetchAllowance ? { attempts: refetchAllowance.attempts, onSendsConsumed: deferredRefetch?.report ?? refetchReporter } : {}),
      },
    );
    if (parsed._anthropicImageOwner && sendBudgetState.adapterSendBudget?.spendEnforced) {
      bindAdapterResponseSpend(response, refetchReporter?.recordUsage);
    }
    return await observeResponsesRecoveryResponse(response, upstream.signal);
  } finally {
    refetchAllowance?.permit?.release();
  }
}

export function createFastDowngradeWorkflowCharger(sendBudgetState: AdapterDispatchSendBudgetState, recovery: AttemptRecoveryKind): () => void {
  let charged = false;
  return () => {
    if (recovery !== "anthropic-fast-downgrade" || charged) return;
    charged = true;
    if (!sendBudgetState.adapterSendBudget || !hasWorkflowSendObserver(sendBudgetState.adapterSendBudget)) chargeWorkflowSends(sendBudgetState.workflowRootId, 1);
  };
}

export function createAdapterSendSetup(
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "logCtx" | "req">,
  admissionState: ResponsesAdmissionState,
  requestState: AdapterDispatchRequestState,
  transportState: AdapterDispatchTransportState,
  responseEffects: Pick<ResponsesEffects, "cancelResponseCompletion" | "notifyResponseComplete" | "refreshRequestToolAliases">,
  sendBudgetState: AdapterDispatchSendBudgetState,
) {
  const { options, config, req } = requestContext;
  const { parsed, route } = requestState;
  let selfContainedJudgment: boolean | undefined;
  const directRequest = options.directRequest;
  const requestIsSelfContained = (): boolean =>
    selfContainedJudgment ??= selfContainedResponsesBody(directRequest ? { ...(parsed._rawBody as Record<string, unknown>), ...directRequest.bridgeConversation() } : parsed._rawBody);
  const claimPreHeaderResend = (): boolean => !options.providerPersistent && authorizeResendForRecovery(
    "pre-header", "connection-reset", ambiguousResendAllowanceFor(route.provider, requestIsSelfContained, sendBudgetState.claimAmbiguousResend),
  ).allowed;
  const upstream = new AbortController();
  const cleanupUpstreamAbort = linkAbortSignal(upstream, options.abortSignal);
  const resolveRotatedCopilotSelection = async (provider = route.provider): Promise<Response | undefined> => {
    try { await transportState.resolveCopilotSelection(parsed, false, provider); }
    catch (error) {
      cleanupUpstreamAbort(); upstream.abort();
      if ((options.abortSignal ?? req.signal).aborted) return clientCancelledResponse();
      return transportState.copilotRefusalResponse(error) ?? formatErrorResponse(502, "upstream_error", "GitHub Copilot Auto negotiation failed.");
    }
  };
  const connectTimeoutMs = () => providerConnectTimeoutMs(config, responsesTimeoutProvider(options, route.provider));
  const connectMs = resolveConnectTimeoutMs(connectTimeoutMs(), { localUpstream: isLocalUpstream(route.provider.baseUrl) });
  const sendConnectMs = () => route.provider.authMode === "forward" ? resolveConnectTimeoutMs(connectTimeoutMs(), { localUpstream: isLocalUpstream(route.provider.baseUrl) }) : 0;
  transportState.activeAdapter = transportState.adapter;
  const antigravityPoolActivated = route.providerName === "google-antigravity" && isGenericOAuthFailoverEnabled(config, route.providerName);
  const antigravityDenial = createAntigravityModelDenialRecovery();
  const antigravityQuarantineTrust = captureAntigravityQuarantineTrust(route.providerName);
  const handoffReplay = transportState.credentialReplayHandoff;
  transportState.credentialReplayHandoff = undefined;
  const autoPauseEnabled = effectiveAccountAutoPause(config.providers[route.providerName]) !== undefined;
  const billingPoolRequest = isAnthropicBillingKeyPool(route.provider);
  let billingRecoveryActive = false;
  const imageRecovery = route.provider.anthropicImageContextRecovery === true && transportState.activeAdapter.name === "anthropic"
    ? createAnthropicImageRecovery(requestContext, requestState, transportState, sendBudgetState, connectMs) : undefined;
  const reserveCompactRetrySpend = () => sendBudgetState.compactHandoffSendCeiling !== undefined && sendBudgetState.adapterSendBudget?.spendEnforced === true;
  const genericRefetchCountsSends = () => !!sendBudgetState.workflowRootId || options.comboAttempt === true || sendBudgetState.adapterSendBudget?.spendEnforced === true
    || transientRetryPolicyFor(route.provider) !== null || resetReplayPolicyFor(route.provider) !== null
    || !!transportState.anthropicInstance || billingPoolRequest || billingRecoveryActive || autoPauseEnabled || imageRecovery !== undefined;
  const sendCtx: AdapterSendContext = {
    requestContext, admissionState, requestState, transportState, responseEffects, sendBudgetState, upstream, cleanupUpstreamAbort,
    sendConnectMs, claimPreHeaderResend,
    observeDispatch: request => createPacingDispatchObserver(config, route, admissionState, parsed, () => request),
    dispatchGuard: () => isCanonicalOpenAiForwardProvider(route.provider)
      ? createPacedDispatchGuard(parsed, undefined, admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined,
    antigravityDenial, billingPoolRequest, reserveCompactRetrySpend, genericRefetchCountsSends,
  };
  return {
    upstream, cleanupUpstreamAbort, resolveRotatedCopilotSelection, connectTimeoutMs, connectMs,
    antigravityPoolActivated, antigravityDenial, antigravityQuarantineTrust, handoffReplay, autoPauseEnabled,
    billingPoolRequest, imageRecovery, reserveCompactRetrySpend, genericRefetchCountsSends, sendCtx,
    getBillingRecoveryActive: () => billingRecoveryActive,
    setBillingRecoveryActive: (active: boolean) => { billingRecoveryActive = active; },
  };
}
